import Notification from '../models/Notification.js';
import {
  NOTIFICATION_TYPE,
  NOTIFICATION_KEEP_DAYS,
  NOTIFICATION_KEEP_PER_USER,
} from '../config/constants.js';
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

/*
  Where the lead came from, in both languages.

  An agent picking up the bell wants to know whether this is someone who
  tapped an advert a minute ago or a name off a spreadsheet, because the two
  are answered differently — the first is still holding their phone. The
  frontend has these labels too, but a notification is written once, on the
  server, and stored in both languages.
*/
const SOURCE_AR = Object.freeze({
  meta_facebook: 'فيسبوك',
  meta_instagram: 'إنستجرام',
  tiktok: 'تيك توك',
  snapchat: 'سناب شات',
  website: 'الموقع الإلكتروني',
  walk_in: 'زيارة مباشرة',
  phone: 'اتصال هاتفي',
  referral: 'ترشيح',
  import: 'ملف مرفوع',
  manual: 'إدخال يدوي',
});

const SOURCE_EN = Object.freeze({
  meta_facebook: 'Facebook',
  meta_instagram: 'Instagram',
  tiktok: 'TikTok',
  snapchat: 'Snapchat',
  website: 'Website',
  walk_in: 'Walk-in',
  phone: 'Phone call',
  referral: 'Referral',
  import: 'Uploaded file',
  manual: 'Entered by hand',
});

/** The source as a person reads it, in one language. */
const sourceLabel = (lead, locale) =>
  (locale === 'ar' ? SOURCE_AR : SOURCE_EN)[lead?.source] ?? lead?.source ?? null;

export function notifyLeadAssigned(agentId, lead) {
  /*
    The source leads the body, before the name.

    An agent reads the first few words of a bell item and nothing else, and
    "Facebook" tells them this person tapped an advert minutes ago and is
    still holding their phone. A name off an uploaded file is the same
    notification otherwise, and is not the same call.
  */
  const ar = sourceLabel(lead, 'ar');
  const en = sourceLabel(lead, 'en');
  const campaign = lead.meta?.campaignName || lead.meta?.formName || null;

  return notify({
    user: agentId,
    type: NOTIFICATION_TYPE.LEAD_ASSIGNED,
    title: { ar: 'عميل جديد تم إسناده إليك', en: 'A new lead was assigned to you' },
    body: {
      ar: [ar, lead.fullName, lead.courseRaw || 'استفسار عام', campaign]
        .filter(Boolean)
        .join(' · '),
      en: [en, lead.fullName, lead.courseRaw || 'General enquiry', campaign]
        .filter(Boolean)
        .join(' · '),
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
  /*
    Written for the media buyer as much as the manager.

    "Ali enrolled Mona" told the person who paid for the ad nothing they
    could use. What they need is which course, what it was worth and which
    campaign produced it — that is the figure that decides where the next
    budget goes, and without it the loop between spending and results was
    never closed inside the CRM at all.
  */
  const course = lead.courseRaw || null;
  const campaign = lead.meta?.campaignName || lead.meta?.formName || null;
  const value = lead.dealValue > 0 ? lead.dealValue : null;

  const detailAr = [course, value ? `${value} د.إ` : null, campaign].filter(Boolean).join(' · ');
  const detailEn = [course, value ? `AED ${value}` : null, campaign].filter(Boolean).join(' · ');

  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.LEAD_ENROLLED,
    title: { ar: 'تم التسجيل بنجاح ✅', en: 'Successfully registered ✅' },
    body: {
      ar: `${lead.fullName}${detailAr ? ` — ${detailAr}` : ''}${agentName ? ` · سجّله ${agentName}` : ''}`,
      en: `${lead.fullName}${detailEn ? ` — ${detailEn}` : ''}${agentName ? ` · by ${agentName}` : ''}`,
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
  // Same reasoning as notifyLeadAssigned: the source leads, because it is
  // what tells a manager scanning the bell whether this is live traffic from
  // an advert or a name somebody typed in.
  const campaign = lead.meta?.campaignName || lead.meta?.formName || null;

  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.LEAD_ASSIGNED,
    title: { ar: 'عميل جديد في الفرع', en: 'A new lead in the branch' },
    body: {
      ar: [sourceLabel(lead, 'ar'), lead.fullName, lead.courseRaw || 'استفسار عام', campaign]
        .filter(Boolean)
        .join(' · ') + (agentName ? ` · إلى ${agentName}` : ' · غير موزَّع'),
      en: [sourceLabel(lead, 'en'), lead.fullName, lead.courseRaw || 'General enquiry', campaign]
        .filter(Boolean)
        .join(' · ') + (agentName ? ` · to ${agentName}` : ' · unassigned'),
    },
    lead: lead._id,
    link: `/leads/${lead._id}`,
  });
}

/** A lead's status moved, for everyone other than whoever moved it. */
/*
  Status names, for a message a person reads.

  The notification body was printing the enum key — "interested → enrolled"
  — straight into a bell item an Arabic-speaking agent reads. The frontend
  locale files hold the real labels, but a notification is written once, on
  the server, and stored in both languages, so the two it needs live here.
*/
const STATUS_AR = Object.freeze({
  new: 'جديد',
  contacted: 'تم التواصل',
  interested: 'مهتم',
  follow_up: 'متابعة لاحقة',
  enrolled: 'تم التسجيل',
  not_interested: 'غير مهتم',
  no_response: 'لا يرد',
  closed: 'مغلق',
});

const STATUS_EN = Object.freeze({
  new: 'New',
  contacted: 'Contacted',
  interested: 'Interested',
  follow_up: 'Follow up',
  enrolled: 'Enrolled',
  not_interested: 'Not interested',
  no_response: 'No response',
  closed: 'Closed',
});

export function notifyStatusChanged(recipientIds, lead, { from, to, actorName }) {
  return notifyMany(recipientIds, {
    type: NOTIFICATION_TYPE.SYSTEM,
    title: { ar: 'تغيّرت حالة عميل', en: 'A lead changed status' },
    body: {
      ar: `${lead.fullName}: ${STATUS_AR[from] ?? from} ← ${STATUS_AR[to] ?? to}${actorName ? ` · ${actorName}` : ''}`,
      en: `${lead.fullName}: ${STATUS_EN[from] ?? from} → ${STATUS_EN[to] ?? to}${actorName ? ` · ${actorName}` : ''}`,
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

// ---------------------------------------------------------------- upkeep --

/** Delete in batches: one deleteMany over a hundred thousand rows is a long
 *  write on a small cluster, and the first run has that much to clear. */
async function deleteInBatches(filter, batch = 2000) {
  let removed = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const ids = await Notification.find(filter).select('_id').limit(batch).lean();
    if (ids.length === 0) return removed;
    // eslint-disable-next-line no-await-in-loop
    const { deletedCount } = await Notification.deleteMany({ _id: { $in: ids.map((d) => d._id) } });
    removed += deletedCount ?? 0;
    if (ids.length < batch) return removed;
  }
}

/**
 * Keep the bell to what anyone would actually read.
 *
 * Two rules, both about age and volume only — never about type, never about
 * whether something was read. A notification behaves exactly as it always
 * has for the whole time anyone would look at it; this decides when the row
 * stops being worth storing.
 *
 *   1. Older than NOTIFICATION_KEEP_DAYS, for everyone.
 *   2. Beyond NOTIFICATION_KEEP_PER_USER for one person, newest kept.
 *
 * The schema also carries a sixty-day TTL index. It stays as a backstop: an
 * index's expiry cannot be changed by redeploying the schema, and a second
 * safety net costs nothing. This job is the policy that actually bites.
 */
export async function trimNotifications() {
  const cutoff = new Date(Date.now() - NOTIFICATION_KEEP_DAYS * 24 * 60 * 60 * 1000);
  const byAge = await deleteInBatches({ createdAt: { $lt: cutoff } });

  let byCount = 0;
  const users = await Notification.distinct('user');

  for (const user of users) {
    // The timestamp of the Nth newest: everything at or past it goes. One
    // indexed lookup per person rather than reading their whole list.
    // eslint-disable-next-line no-await-in-loop
    const edge = await Notification.find({ user })
      .sort({ createdAt: -1 })
      .skip(NOTIFICATION_KEEP_PER_USER)
      .limit(1)
      .select('createdAt')
      .lean();

    if (edge.length === 0) continue;
    // eslint-disable-next-line no-await-in-loop
    byCount += await deleteInBatches({ user, createdAt: { $lte: edge[0].createdAt } });
  }

  return { byAge, byCount, total: byAge + byCount };
}
