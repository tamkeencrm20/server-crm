import cron from 'node-cron';
import dayjs from 'dayjs';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import Lead from '../models/Lead.js';
import Notification from '../models/Notification.js';
import { TERMINAL_STATUSES, LEAD_STATUS, NOTIFICATION_TYPE, DEFAULT_TIMEZONE } from '../config/constants.js';
import {
  notifyFollowUpDue,
  notifyLeadStale,
  trimNotifications,
} from '../services/notification.service.js';
import Assignment from '../models/Assignment.js';
import { distributeUnassigned, reassignLateLeads } from '../services/distribution.service.js';
import { retryFailedEvents } from '../modules/meta/meta.routes.js';
import { flushConversionEvents } from '../services/metaConversions.service.js';

/**
 * The scheduled half of the automation. Everything here is idempotent — a job
 * that runs twice must not send the same reminder twice, which is why each one
 * checks for a recent notification before creating another.
 */

const tz = { timezone: DEFAULT_TIMEZONE };

/** Has this user already been told about this lead recently? */
async function alreadyNotified(userId, leadId, type, withinHours) {
  const since = dayjs().subtract(withinHours, 'hour').toDate();
  const existing = await Notification.findOne({
    user: userId,
    lead: leadId,
    type,
    createdAt: { $gte: since },
  }).select('_id');
  return Boolean(existing);
}

/** Every 15 minutes: ping agents whose follow-up time has arrived. */
async function followUpReminders() {
  const due = await Lead.find({
    status: { $nin: TERMINAL_STATUSES },
    assignedTo: { $ne: null },
    nextFollowUpAt: { $ne: null, $lte: new Date() },
  })
    .select('fullName assignedTo nextFollowUpAt')
    .limit(500);

  let sent = 0;
  for (const lead of due) {
    // eslint-disable-next-line no-await-in-loop
    if (await alreadyNotified(lead.assignedTo, lead._id, NOTIFICATION_TYPE.FOLLOW_UP_DUE, 12)) continue;
    // eslint-disable-next-line no-await-in-loop
    await notifyFollowUpDue(lead.assignedTo, lead);
    sent += 1;
  }

  if (sent > 0) logger.info(`Follow-up reminders sent: ${sent}`);
  return sent;
}

/**
 * Hourly: a lead that has been sitting on "new" past the SLA is the single
 * biggest cause of lost enrolments, so the owning agent gets nudged.
 *
 * Cold records are left out. The SLA is a promise about answering someone
 * who just asked, and a spreadsheet row from last spring never asked —
 * every import would otherwise fire one alert per row an hour later, which
 * is the flood the cold pile exists to prevent. Silencing the arrival
 * notification alone did not fix it, because this job finds them again by
 * their status, not by how they arrived.
 */
async function staleLeadAlerts() {
  const cutoff = dayjs().subtract(env.LEAD_STALE_HOURS, 'hour').toDate();

  const stale = await Lead.find({
    status: LEAD_STATUS.NEW,
    isCold: { $ne: true },
    assignedTo: { $ne: null },
    contactAttempts: 0,
    assignedAt: { $ne: null, $lte: cutoff },
  })
    .select('fullName assignedTo assignedAt')
    .limit(500);

  let sent = 0;
  for (const lead of stale) {
    // eslint-disable-next-line no-await-in-loop
    if (await alreadyNotified(lead.assignedTo, lead._id, NOTIFICATION_TYPE.LEAD_STALE, 24)) continue;
    // eslint-disable-next-line no-await-in-loop
    await notifyLeadStale(lead.assignedTo, lead, env.LEAD_STALE_HOURS);
    sent += 1;
  }

  if (sent > 0) logger.info(`Stale lead alerts sent: ${sent}`);
  return sent;
}

/**
 * Every 10 minutes: retry the unassigned queue. Leads land there when no agent
 * was available; this picks them up as soon as someone comes back on shift.
 */
async function retryUnassigned() {
  const result = await distributeUnassigned({}, 100);
  if (result.assigned > 0) logger.info(`Unassigned queue swept: ${result.assigned}/${result.total} distributed`);
  return result;
}

/**
 * Re-attempt the Meta deliveries that never became leads.
 *
 * Meta is told 200 before the lead is fetched and never resends, so a token
 * that expired overnight would otherwise cost every lead until someone
 * noticed. This picks them up on its own once the token is fixed.
 */
async function retryFailedMetaEvents() {
  const result = await retryFailedEvents();
  if (result.recovered > 0) {
    logger.info(`Meta retry sweep: ${result.recovered}/${result.total} recovered`);
  }
  return result;
}

/**
 * Every minute: move on the leads nobody answered.
 *
 * A minute is the right granularity for a ten-minute rule — on a five-minute
 * schedule a "ten minute" deadline is really anywhere from ten to fifteen,
 * and the agent who lost a lead at 14 minutes is right to call that arbitrary.
 * The query is indexed and matches almost nothing most minutes.
 */
async function lateLeadSweep() {
  return reassignLateLeads();
}

/**
 * Nightly, at an hour nobody is working: housekeeping.
 *
 * Delivery is untouched — this runs long after the notification was shown,
 * socketed and pushed. It only decides how much of the record is kept, and
 * clears the stored list of eligible agents from old assignment rows, a field
 * nothing reads. Both are about weight, not behaviour.
 */
async function nightlyUpkeep() {
  const trimmed = await trimNotifications();
  if (trimmed.total > 0) {
    logger.info(
      `Notifications trimmed: ${trimmed.byAge} past their keep-by, ${trimmed.byCount} over the per-person cap`,
    );
  }

  // Rows written before the field was dropped from the model. After the first
  // night this matches nothing and costs one count.
  //
  // Through the driver, not the model: Mongoose strips a path the schema no
  // longer declares, so the $unset silently did nothing while timestamps kept
  // the update non-empty — every row reported as modified, every night, with
  // the field still on every one of them.
  const { modifiedCount } = await Assignment.collection.updateMany(
    { eligibleAgents: { $exists: true } },
    { $unset: { eligibleAgents: '' } },
  );
  if (modifiedCount > 0) logger.info(`Assignment rows slimmed: ${modifiedCount}`);

  return { ...trimmed, assignmentsSlimmed: modifiedCount };
}

export function startJobs() {
  if (!env.ENABLE_CRON) {
    logger.warn('Scheduled jobs are disabled (ENABLE_CRON=false)');
    return [];
  }

  const tasks = [
    cron.schedule('*/15 * * * *', () => followUpReminders().catch((e) => logger.error('followUpReminders failed', e)), tz),
    cron.schedule('0 * * * *', () => staleLeadAlerts().catch((e) => logger.error('staleLeadAlerts failed', e)), tz),
    cron.schedule('*/10 * * * *', () => retryUnassigned().catch((e) => logger.error('retryUnassigned failed', e)), tz),
    cron.schedule('*/20 * * * *', () => retryFailedMetaEvents().catch((e) => logger.error('retryFailedMetaEvents failed', e)), tz),

    /*
      Lead stages back to Meta.

      Meta asks for at least once a day and prefers real time. Five minutes is
      the compromise: fast enough that the media buyer sees the morning's
      calls reflected the same morning, slow enough that a busy hour is a few
      batched calls rather than one per status change. It is the retry as
      well — a failed row is picked up by the next pass, so a token that
      expires overnight costs minutes of delay rather than a day of events.
    */
    cron.schedule('*/5 * * * *', () => flushConversionEvents().catch((e) => logger.error('flushConversionEvents failed', e)), tz),
    cron.schedule('* * * * *', () => lateLeadSweep().catch((e) => logger.error('lateLeadSweep failed', e)), tz),
    cron.schedule('30 3 * * *', () => nightlyUpkeep().catch((e) => logger.error('nightlyUpkeep failed', e)), tz),
  ];

  // Once shortly after boot as well, not only at half three. A deploy that
  // fixes a backlog should not leave it sitting for another day, and after
  // the first pass there is nothing left to find: the queries are indexed and
  // match nothing, so a restart costs a few milliseconds. Delayed so it does
  // not compete with the first requests after a release.
  setTimeout(() => {
    nightlyUpkeep().catch((e) => logger.error('nightlyUpkeep failed on start-up', e));
  }, 2 * 60 * 1000).unref();

  logger.info(`Scheduled jobs started (${tasks.length}) on ${DEFAULT_TIMEZONE}`);
  return tasks;
}

export const jobs = {
  followUpReminders,
  staleLeadAlerts,
  retryUnassigned,
  retryFailedMetaEvents,
  lateLeadSweep,
  nightlyUpkeep,
};
