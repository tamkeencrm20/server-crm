import dayjs from 'dayjs';
import Lead from '../models/Lead.js';
import User from '../models/User.js';
import Activity from '../models/Activity.js';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import { normalizePhone } from '../utils/phone.js';
import { assignLead } from './distribution.service.js';
import {
  notifyLeadArrived,
  notifyLeadEnrolled,
  notifyStatusChanged,
} from './notification.service.js';
import { enrolmentWatchers, leadWatchers, statusWatchers } from './audience.service.js';
import { recordRawLead, recordStatusChange } from './metaConversions.service.js';
import { emitTo, room } from './realtime.js';
import {
  ACTIVITY_TYPE,
  LEAD_STATUS,
  ROLES,
  STATUS_TRANSITIONS,
  TERMINAL_STATUSES,
  WON_STATUSES,
} from '../config/constants.js';
import { badRequest, conflict } from '../utils/errors.js';

/**
 * Look for an existing lead that is really the same person.
 *
 * Two guards, in order of strength:
 *   1. Meta's own leadgen id — exact, and the reason webhook retries are safe.
 *   2. Same normalised phone within the dedupe window.
 *
 * @returns {Promise<import('mongoose').Document|null>}
 */
export async function findDuplicate({ phone, metaLeadgenId }) {
  if (metaLeadgenId) {
    const byMeta = await Lead.findOne({ 'meta.leadgenId': String(metaLeadgenId) });
    if (byMeta) return byMeta;
  }

  const normalized = normalizePhone(phone);
  if (!normalized) return null;

  const since = dayjs().subtract(env.LEAD_DEDUPE_WINDOW_DAYS, 'day').toDate();
  return Lead.findOne({ phone: normalized, isDuplicate: false, createdAt: { $gte: since } }).sort({
    createdAt: -1,
  });
}

/**
 * Create a lead and run it through the automation: de-duplicate, persist,
 * distribute, notify. The single entry point used by the Meta webhook, the
 * manual create form, and CSV import, so all three behave identically.
 *
 * @param {object} draft lead fields
 * @param {object} [options]
 * @param {boolean} [options.autoAssign=true]
 * @param {string}  [options.createdBy] user id, for manually entered leads
 * @param {boolean} [options.throwOnDuplicate=false] manual entry wants an error;
 *   the webhook wants a quiet no-op so Meta stops retrying.
 * @returns {Promise<{lead, duplicate: boolean, assignment: object|null}>}
 */
export async function intakeLead(
  draft,
  { autoAssign = true, createdBy, throwOnDuplicate = false, allowDuplicate = false, notify = true } = {},
) {
  /*
    Skipped when a person has deliberately said this repeat is the point.

    Not the same as `throwOnDuplicate: false`, which merges the enquiry into
    the lead that already exists — right for a webhook, where a repeat really
    is the same person asking twice. A trainee enrolling on a second diploma
    needs a second record, so the lookup is not run at all.
  */
  const matched = allowDuplicate
    ? null
    : await findDuplicate({
        phone: draft.phone,
        metaLeadgenId: draft.meta?.leadgenId,
      });

  /*
    Someone who has already enrolled and comes back is a second registration,
    not a repeat enquiry.

    The duplicate guard exists so two agents never ring one person about the
    same thing. That reasoning stops at the point of sale: a trainee who
    finished a diploma in Ajman and signs up for another in Dubai is doing
    exactly what the centre wants, and merging it into the first record made
    the second one disappear — the person read as one registration, the
    course they had just paid for was never on their file, and the enrolment
    was missing from every count that mattered.

    Only a lead that actually enrolled qualifies. One still being chased is
    the case the guard is for, and stays protected.

    Dropped to null rather than handled here, so the second registration goes
    down the same path as any other new lead: created, logged, distributed,
    announced. A branch of its own would be a second copy of all of that,
    quietly drifting from the first.
  */
  const isFurtherRegistration = Boolean(matched) && WON_STATUSES.includes(matched.status);
  if (isFurtherRegistration) {
    logger.info(
      `Phone matches lead ${matched._id}, which is already enrolled — recording a second registration`,
    );
  }

  const existing = isFurtherRegistration ? null : matched;

  if (existing) {
    if (throwOnDuplicate) {
      // Name the colleague who already has this person. "Duplicate" on its own
      // leaves the next question unanswered — whether to drop it or go and ask
      // someone — and two agents calling the same lead is how a centre loses
      // one. Falling back to the bare message keeps the failure useful even if
      // the lookup cannot resolve a name.
      const owner = existing.assignedTo
        ? await User.findById(existing.assignedTo).select('name').lean()
        : null;

      throw conflict(
        owner
          ? `This phone number already belongs to a lead handled by ${owner.name}`
          : 'This phone number already belongs to a lead waiting in the unassigned queue',
        {
          code: 'DUPLICATE_LEAD',
          details: {
            leadId: String(existing._id),
            assignedTo: existing.assignedTo ? String(existing.assignedTo) : null,
            assignedToName: owner?.name ?? null,
            status: existing.status,
            createdAt: existing.createdAt,
          },
        },
      );
    }

    // Record the repeat enquiry on the original lead instead of creating a
    // second one, so the owning agent sees the person came back.
    await Activity.log({
      lead: existing._id,
      branch: existing.branch,
      type: ACTIVITY_TYPE.SYSTEM,
      note: `Duplicate enquiry received from ${draft.source ?? 'unknown source'} and merged into this lead`,
      isSystem: true,
    });
    await Lead.updateOne({ _id: existing._id }, { $set: { lastActivityAt: new Date() } });

    logger.info(`Duplicate lead ignored (matches ${existing._id})`);
    return { lead: existing, duplicate: true, assignment: null };
  }

  const lead = await Lead.create({ ...draft, createdBy });

  await Activity.log({
    lead: lead._id,
    branch: lead.branch,
    actor: createdBy,
    type: ACTIVITY_TYPE.SYSTEM,
    note: isFurtherRegistration
      ? `A further registration for someone already enrolled — from ${lead.source}`
      : `Lead created from ${lead.source}`,
    isSystem: !createdBy,
  });

  // An incomplete or synthetic lead is stored, but never handed to anyone:
  // an agent cannot phone a missing number, and a testing-tool lead is not a
  // customer at all. Both wait in the unassigned queue for a human.
  const deliverable = !lead.dataIssue && !lead.isTest;

  let assignment = null;
  if (autoAssign && deliverable) {
    assignment = await assignLead(lead, { notify });
  }

  // The agent was told directly by assignLead. Everyone else who watches the
  // branch — its leaders, its media buyer, the admins — is copied in here,
  // once, rather than each of them polling a list they are not looking at.
  //
  // `notify` silences both halves, not just the agent's. It used to apply
  // only to assignLead, so a spreadsheet of three thousand rows wrote three
  // thousand bell items for every manager, media buyer and admin in the
  // branch — the single largest thing in the database by the time anyone
  // looked. A bulk import sends one summary per agent instead; see
  // import.service.js.
  if (deliverable && notify) {
    leadWatchers(lead, assignment?.agent?._id)
      .then((ids) => notifyLeadArrived(ids, lead, assignment?.agent?.name))
      .catch((err) => logger.error('Could not notify the branch about a new lead', err));
  }

  // Tell Meta the lead arrived.
  //
  // This is the first stage of the funnel and the one the rest is measured
  // against: Meta expects one of these for every lead it delivered, so that
  // the later stages read as a proportion of something rather than as a
  // handful of unexplained events. Does nothing for a lead Meta did not send.
  recordRawLead(lead).catch((err) =>
    logger.error('Could not record the raw lead stage for Meta', err),
  );

  emitTo([room.branch(String(lead.branch)), room.admins()], 'lead:created', {
    leadId: String(lead._id),
    fullName: lead.fullName,
    source: lead.source,
  });

  return { lead, duplicate: false, assignment };
}

/**
 * Move a lead through the pipeline, keeping every derived field honest:
 * timestamps, contact counters, the agent's open-lead count, and the timeline.
 *
 * @param {import('mongoose').Document} lead
 * @param {string} nextStatus
 * @param {import('mongoose').Document} actor
 * @param {object} [extra]
 * @param {string} [extra.note]
 * @param {Date}   [extra.nextFollowUpAt]
 * @param {number} [extra.dealValue]
 * @param {string} [extra.lostReason]
 */
export async function changeLeadStatus(lead, nextStatus, actor, extra = {}) {
  const current = lead.status;

  if (current === nextStatus) {
    throw badRequest(`Lead is already marked as "${nextStatus}"`, { code: 'STATUS_UNCHANGED' });
  }

  const allowed = STATUS_TRANSITIONS[current] ?? [];
  if (!allowed.includes(nextStatus)) {
    throw badRequest(`Cannot move a lead from "${current}" to "${nextStatus}"`, {
      code: 'INVALID_TRANSITION',
      details: { from: current, to: nextStatus, allowed },
    });
  }

  const now = new Date();
  const wasOpen = !TERMINAL_STATUSES.includes(current);
  const nowOpen = !TERMINAL_STATUSES.includes(nextStatus);

  lead.status = nextStatus;
  lead.statusChangedAt = now;
  lead.lastActivityAt = now;

  // Someone cold who says yes is not cold any more.
  //
  // The whole point of the cold pile is that it is worked at a different
  // pace from the leads arriving today. The moment one of those old records
  // shows interest they are a live opportunity and belong where the team is
  // actually looking — leaving them behind is how a sale gets lost to the
  // list it came in on.
  //
  // Only `isCold` changes. Their source stays what it has always been, so
  // the campaign reporting still shows where they originally came from.
  if (lead.isCold && nextStatus === LEAD_STATUS.INTERESTED) {
    lead.isCold = false;
    lead.promotedFromColdAt = now;
  }

  // The first move off "new" is the response the KPI dashboard measures.
  if (current === LEAD_STATUS.NEW && !lead.firstContactedAt) {
    lead.firstContactedAt = now;
  }
  if (nextStatus === LEAD_STATUS.CONTACTED || nextStatus === LEAD_STATUS.NO_RESPONSE) {
    lead.contactAttempts += 1;
  }

  if (nextStatus === LEAD_STATUS.FOLLOW_UP) {
    if (!extra.nextFollowUpAt) {
      throw badRequest('A follow-up date is required when setting the status to "follow_up"', {
        code: 'FOLLOW_UP_DATE_REQUIRED',
      });
    }
    lead.nextFollowUpAt = extra.nextFollowUpAt;
  } else if (TERMINAL_STATUSES.includes(nextStatus)) {
    lead.nextFollowUpAt = undefined;
  } else if (extra.nextFollowUpAt) {
    lead.nextFollowUpAt = extra.nextFollowUpAt;
  }

  if (WON_STATUSES.includes(nextStatus)) {
    lead.enrolledAt = now;
    if (extra.dealValue != null) lead.dealValue = extra.dealValue;
  }
  if (nextStatus === LEAD_STATUS.NOT_INTERESTED || nextStatus === LEAD_STATUS.CLOSED) {
    if (extra.lostReason) lead.lostReason = extra.lostReason;
  }

  await lead.save();

  // Keep the agent's open-lead counter in step with the pipeline.
  if (lead.assignedTo && wasOpen !== nowOpen) {
    await User.updateOne({ _id: lead.assignedTo }, { $inc: { openLeadsCount: nowOpen ? 1 : -1 } });
  }

  await Activity.log({
    lead: lead._id,
    branch: lead.branch,
    actor: actor._id,
    type: ACTIVITY_TYPE.STATUS_CHANGE,
    fromStatus: current,
    toStatus: nextStatus,
    note: extra.note,
    scheduledFor: lead.nextFollowUpAt,
  });

  // And tell Meta, for the leads Meta sent.
  //
  // Not awaited and never allowed to throw: an ad network being unreachable
  // is not a reason an agent cannot mark someone interested. The row is
  // written here and posted by the job, so nothing is lost either way.
  recordStatusChange(lead, nextStatus, now).catch((err) =>
    logger.error('Could not record a stage change for Meta', err),
  );

  if (WON_STATUSES.includes(nextStatus)) {
    // An enrolment is its own event, and it is the one people are waiting
    // for. The generic "status changed" is suppressed below rather than
    // sent alongside it: a leader was getting two bell items for the same
    // moment, and the duller of the two was arriving second.
    enrolmentWatchers(lead, actor?._id)
      .then((ids) => notifyLeadEnrolled(ids, lead, actor?.name))
      .catch((err) => logger.error('Could not notify about an enrolment', err));
  } else {
    statusWatchers(lead, actor?._id)
      .then((ids) => notifyStatusChanged(ids, lead, { from: current, to: nextStatus, actorName: actor?.name }))
      .catch((err) => logger.error('Could not notify about a status change', err));
  }

  emitTo([room.branch(String(lead.branch)), room.admins()], 'lead:status', {
    leadId: String(lead._id),
    from: current,
    to: nextStatus,
  });

  return lead;
}

/**
 * Record a contact attempt (call, WhatsApp, note) without necessarily moving
 * the lead through the pipeline.
 */
export async function logContact(lead, actor, { type, note, callOutcome, callDurationSeconds, nextFollowUpAt }) {
  const now = new Date();

  lead.lastActivityAt = now;
  if (type === ACTIVITY_TYPE.CALL || type === ACTIVITY_TYPE.WHATSAPP) {
    lead.contactAttempts += 1;
    if (!lead.firstContactedAt) lead.firstContactedAt = now;
  }
  if (nextFollowUpAt) lead.nextFollowUpAt = nextFollowUpAt;

  await lead.save();

  return Activity.log({
    lead: lead._id,
    branch: lead.branch,
    actor: actor._id,
    type,
    note,
    callOutcome,
    callDurationSeconds,
    scheduledFor: nextFollowUpAt,
  });
}
