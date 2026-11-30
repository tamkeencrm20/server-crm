import Notification from '../models/Notification.js';
import { NOTIFICATION_TYPE } from '../config/constants.js';
import { emitTo, room } from './realtime.js';
import { pushToUsers } from './push.service.js';
import logger from '../utils/logger.js';

/**
 * Persist a notification and push it down the recipient's socket immediately.
 * Notifications are best-effort: a failure here must never roll back the
 * business action that triggered it.
 */
export async function notify({ user, type, title, body, lead, link }) {
  if (!user) return null;
  try {
    const doc = await Notification.create({ user, type, title, body, lead, link });
    emitTo(room.user(user), 'notification:new', doc.toJSON());

    // The socket reaches whoever has the app open; this reaches everyone
    // else. Deliberately not awaited — a phone that is off or a slow round
    // trip to Firebase must not hold up the request that caused this, and
    // the notification is already stored and delivered to anyone watching.
    pushToUsers([user], {
      title,
      body,
      link,
      data: { type, leadId: lead ? String(lead) : '' },
    }).catch((err) => logger.error('Push delivery failed', err));

    return doc;
  } catch (err) {
    logger.error('Failed to create notification', err);
    return null;
  }
}

/** Fan a single notification out to many recipients. */
export async function notifyMany(userIds, payload) {
  const unique = [...new Set(userIds.filter(Boolean).map(String))];
  return Promise.all(unique.map((user) => notify({ ...payload, user })));
}

// ---------------------------------------------------------------------------
// Ready-made notifications for the events the spec calls out.
// ---------------------------------------------------------------------------

export function notifyLeadAssigned(agentId, lead) {
  return notify({
    user: agentId,
    type: NOTIFICATION_TYPE.LEAD_ASSIGNED,
    title: { ar: 'عميل جديد تم إسناده إليك', en: 'A new lead was assigned to you' },
    body: {
      ar: `${lead.fullName} — ${lead.courseRaw || 'استفسار عام'}`,
      en: `${lead.fullName} — ${lead.courseRaw || 'General enquiry'}`,
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

/**
 * One message covering a whole imported batch. A 500-row upload would otherwise
 * ring an agent's bell 500 times, which trains people to ignore the bell.
 */
export function notifyLeadsImported(agentId, count, uploaderName) {
  return notify({
    user: agentId,
    type: NOTIFICATION_TYPE.LEAD_ASSIGNED,
    title: { ar: 'عملاء جدد من ملف مستورد', en: 'New leads from an import' },
    body: {
      ar: `تم إسناد ${count} عميلاً إليك من ملف رفعه ${uploaderName}`,
      en: `${count} leads were assigned to you from a file uploaded by ${uploaderName}`,
    },
    link: '/leads?assignedTo=me&source=import',
  });
}

export function notifyFollowUpDue(agentId, lead) {
  return notify({
    user: agentId,
    type: NOTIFICATION_TYPE.FOLLOW_UP_DUE,
    title: { ar: 'موعد متابعة مستحق', en: 'Follow-up due' },
    body: {
      ar: `حان موعد متابعة ${lead.fullName}`,
      en: `It is time to follow up with ${lead.fullName}`,
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

export function notifyLeadStale(agentId, lead, hours) {
  return notify({
    user: agentId,
    type: NOTIFICATION_TYPE.LEAD_STALE,
    title: { ar: 'عميل بانتظار التواصل', en: 'Lead still waiting' },
    body: {
      ar: `${lead.fullName} لم يتم التواصل معه منذ ${hours} ساعة`,
      en: `${lead.fullName} has not been contacted for ${hours} hours`,
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

export function notifyLeadEnrolled(recipientIds, lead, agentName) {
  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.LEAD_ENROLLED,
    title: { ar: 'تسجيل جديد 🎉', en: 'New enrolment 🎉' },
    body: {
      ar: `${agentName} سجّل ${lead.fullName}`,
      en: `${agentName} enrolled ${lead.fullName}`,
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

/**
 * A lead arrived in the branch — for the people who are not going to call it.
 *
 * Phrased as information rather than a task: the agent got "assigned to
 * you", these people get "arrived". Making both read like an instruction is
 * how a manager ends up with sixty unactionable alerts a day.
 */
export function notifyLeadArrived(recipientIds, lead, agentName) {
  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.LEAD_ASSIGNED,
    title: { ar: 'عميل جديد في الفرع', en: 'A new lead in the branch' },
    body: {
      ar: `${lead.fullName} — ${lead.courseRaw || 'استفسار عام'}` +
        (agentName ? ` · إلى ${agentName}` : ' · غير موزَّع'),
      en: `${lead.fullName} — ${lead.courseRaw || 'General enquiry'}` +
        (agentName ? ` · to ${agentName}` : ' · unassigned'),
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

/** A lead's status moved, for everyone other than whoever moved it. */
export function notifyStatusChanged(recipientIds, lead, { from, to, actorName }) {
  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.SYSTEM,
    title: { ar: 'تغيّرت حالة عميل', en: 'A lead changed status' },
    body: {
      ar: `${lead.fullName}: ${from} ← ${to}${actorName ? ` · ${actorName}` : ''}`,
      en: `${lead.fullName}: ${from} → ${to}${actorName ? ` · ${actorName}` : ''}`,
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

/**
 * A lead was taken from one agent and given to another for not responding.
 *
 * Two different messages on purpose. The agent who lost it needs to know why
 * — silence here reads as the system losing their work. The one who gained
 * it needs to know it is now theirs and the clock is running again.
 */
export function notifyLeadReassigned({ fromAgentId, toAgentId, lead, minutes }) {
  const out = [];

  if (fromAgentId) {
    out.push(
      notify({
        user: fromAgentId,
        type: NOTIFICATION_TYPE.SYSTEM,
        title: { ar: 'سُحب عميل منك', en: 'A lead was moved on' },
        body: {
          ar: `${lead.fullName} — لم تُحدَّث حالته خلال ${minutes} دقيقة`,
          en: `${lead.fullName} — no update within ${minutes} minutes`,
        },
        lead: lead._id,
        link: `/leads/${lead._id}`,
      }),
    );
  }

  if (toAgentId) {
    out.push(
      notify({
        user: toAgentId,
        type: NOTIFICATION_TYPE.LEAD_ASSIGNED,
        title: { ar: 'عميل محوَّل إليك — عاجل', en: 'A lead moved to you — urgent' },
        body: {
          ar: `${lead.fullName} — ينتظر منذ ${minutes} دقيقة`,
          en: `${lead.fullName} — waiting ${minutes} minutes already`,
        },
        lead: lead._id,
        link: `/leads/${lead._id}`,
      }),
    );
  }

  return Promise.all(out);
}

/**
 * A lead three agents have left untouched, now back in the unassigned queue.
 *
 * This is the one alert in the set that is not about a person's workload but
 * about the lead itself. By the time it fires, the automation has done
 * everything it can and is handing the problem to a human on purpose.
 */
export function notifyLeadUnhandled(recipientIds, lead, attempts) {
  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.SYSTEM,
    title: { ar: 'عميل لم يتعامل معه أحد', en: 'A lead nobody handled' },
    body: {
      ar: `${lead.fullName} — مرّ على ${attempts} من المستشارين دون أي تحديث، وأُعيد إلى قائمة غير الموزَّعين`,
      en: `${lead.fullName} — passed ${attempts} agents with no update and is back in the unassigned queue`,
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}
