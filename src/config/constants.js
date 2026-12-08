/**
 * Domain constants shared across the CRM.
 * Values are stable identifiers — never translate them here.
 * Human labels (ar/en) live in the frontend locale files.
 */

export const ROLES = Object.freeze({
  ADMIN: 'admin',             // الإدارة العليا — full access, all branches
  TEAM_LEADER: 'team_leader', // قائد الفريق — own branch, manages the sales team
  MEDIA_BUYER: 'media_buyer', // الميديا باير — own branch, runs the ad platforms
  AGENT: 'agent',             // موظف مبيعات — own leads only
});

export const ROLE_VALUES = Object.values(ROLES);

/**
 * Rank used for "can this user manage that user" checks. Higher = more power.
 *
 * A media buyer sits above an agent because they read the whole branch, but
 * below a team leader because they never touch the sales team or reassign a
 * lead. Keeping them at 2 means `requireLeader` (>= team_leader) still gates
 * every ownership-changing route without one extra check per route.
 */
export const ROLE_RANK = Object.freeze({
  [ROLES.AGENT]: 1,
  [ROLES.MEDIA_BUYER]: 2,
  [ROLES.TEAM_LEADER]: 3,
  [ROLES.ADMIN]: 4,
});

/** Roles whose visibility is a whole branch rather than their own leads. */
export const BRANCH_WIDE_ROLES = Object.freeze([ROLES.TEAM_LEADER, ROLES.MEDIA_BUYER]);

/** Roles that must be tied to a branch. Admins deliberately are not. */
export const BRANCH_BOUND_ROLES = Object.freeze([ROLES.TEAM_LEADER, ROLES.MEDIA_BUYER, ROLES.AGENT]);

/** Lead pipeline — دورة حياة العميل */
export const LEAD_STATUS = Object.freeze({
  NEW: 'new',                     // جديد
  CONTACTED: 'contacted',         // تم التواصل
  INTERESTED: 'interested',       // مهتم
  FOLLOW_UP: 'follow_up',         // متابعة لاحقة
  ENROLLED: 'enrolled',           // تم التسجيل
  NOT_INTERESTED: 'not_interested', // غير مهتم
  NO_RESPONSE: 'no_response',     // لا يرد
  CLOSED: 'closed',               // مغلق
});

export const LEAD_STATUS_VALUES = Object.values(LEAD_STATUS);

/** Statuses that end the sales opportunity — no further follow-up expected. */
export const TERMINAL_STATUSES = Object.freeze([
  LEAD_STATUS.ENROLLED,
  LEAD_STATUS.NOT_INTERESTED,
  LEAD_STATUS.CLOSED,
]);

/** Statuses that count as a won deal. */
export const WON_STATUSES = Object.freeze([LEAD_STATUS.ENROLLED]);

/**
 * Statuses that mean the person wants the course.
 *
 * Enrolment is included: someone who paid was interested, and leaving them out
 * would make a campaign's interest rate fall as it succeeded.
 */
export const INTERESTED_STATUSES = Object.freeze([
  LEAD_STATUS.INTERESTED,
  LEAD_STATUS.FOLLOW_UP,
  LEAD_STATUS.ENROLLED,
]);

/**
 * Statuses that mean the opportunity is gone.
 *
 * "No response" is not here. It is a statement about the phone, not about the
 * person, and a campaign judged on it would be penalised for the sales team's
 * calling hours.
 */
export const LOST_STATUSES = Object.freeze([LEAD_STATUS.NOT_INTERESTED, LEAD_STATUS.CLOSED]);

/**
 * Allowed pipeline transitions. A lead may always stay where it is.
 * Kept deliberately permissive for sales reality (a "not interested" lead
 * can call back), but blocks nonsense like new -> enrolled without contact.
 */
export const STATUS_TRANSITIONS = Object.freeze({
  [LEAD_STATUS.NEW]: [LEAD_STATUS.CONTACTED, LEAD_STATUS.NO_RESPONSE, LEAD_STATUS.NOT_INTERESTED, LEAD_STATUS.CLOSED],
  [LEAD_STATUS.CONTACTED]: [LEAD_STATUS.INTERESTED, LEAD_STATUS.FOLLOW_UP, LEAD_STATUS.NOT_INTERESTED, LEAD_STATUS.NO_RESPONSE, LEAD_STATUS.ENROLLED, LEAD_STATUS.CLOSED],
  [LEAD_STATUS.INTERESTED]: [LEAD_STATUS.FOLLOW_UP, LEAD_STATUS.ENROLLED, LEAD_STATUS.NOT_INTERESTED, LEAD_STATUS.NO_RESPONSE, LEAD_STATUS.CLOSED],
  [LEAD_STATUS.FOLLOW_UP]: [LEAD_STATUS.CONTACTED, LEAD_STATUS.INTERESTED, LEAD_STATUS.ENROLLED, LEAD_STATUS.NOT_INTERESTED, LEAD_STATUS.NO_RESPONSE, LEAD_STATUS.CLOSED],
  [LEAD_STATUS.NO_RESPONSE]: [LEAD_STATUS.CONTACTED, LEAD_STATUS.FOLLOW_UP, LEAD_STATUS.NOT_INTERESTED, LEAD_STATUS.CLOSED],
  [LEAD_STATUS.NOT_INTERESTED]: [LEAD_STATUS.CONTACTED, LEAD_STATUS.FOLLOW_UP, LEAD_STATUS.CLOSED],
  [LEAD_STATUS.ENROLLED]: [LEAD_STATUS.CLOSED],
  [LEAD_STATUS.CLOSED]: [LEAD_STATUS.CONTACTED, LEAD_STATUS.FOLLOW_UP],
});

/** Where a lead came from. */
export const LEAD_SOURCE = Object.freeze({
  META_FACEBOOK: 'meta_facebook',
  META_INSTAGRAM: 'meta_instagram',
  TIKTOK: 'tiktok',
  SNAPCHAT: 'snapchat',
  WEBSITE: 'website',
  WALK_IN: 'walk_in',
  PHONE: 'phone',
  REFERRAL: 'referral',
  IMPORT: 'import',
  MANUAL: 'manual',
});

export const LEAD_SOURCE_VALUES = Object.values(LEAD_SOURCE);

/**
 * Leads that arrive on their own, from an advert, while the person is still
 * at their phone.
 *
 * Only these are worth a response clock. Someone who filled a form a minute
 * ago is comparing centres right now, so ten minutes of silence loses them.
 * A row from a spreadsheet is a backlog — the number may be months old, and
 * moving it between agents because nobody rang within ten minutes creates
 * churn without creating urgency.
 */
export const INBOUND_AD_SOURCES = Object.freeze([
  LEAD_SOURCE.META_FACEBOOK,
  LEAD_SOURCE.META_INSTAGRAM,
  LEAD_SOURCE.TIKTOK,
  LEAD_SOURCE.SNAPCHAT,
  LEAD_SOURCE.WEBSITE,
]);

/**
 * Which ad network a source belongs to, for the sources that have one.
 *
 * Facebook and Instagram are both Meta: they share an ads manager, a budget
 * and a campaign, so reporting them as two networks would split every
 * campaign in half. They stay separate as *sources* because the agent
 * calling the person wants to know which app they came from.
 */
export const SOURCE_NETWORK = Object.freeze({
  [LEAD_SOURCE.META_FACEBOOK]: 'meta',
  [LEAD_SOURCE.META_INSTAGRAM]: 'meta',
  [LEAD_SOURCE.TIKTOK]: 'tiktok',
  [LEAD_SOURCE.SNAPCHAT]: 'snapchat',
});

/** Follow-up activity types recorded against a lead. */
export const ACTIVITY_TYPE = Object.freeze({
  CALL: 'call',
  WHATSAPP: 'whatsapp',
  EMAIL: 'email',
  MEETING: 'meeting',
  NOTE: 'note',
  STATUS_CHANGE: 'status_change',
  ASSIGNMENT: 'assignment',
  SYSTEM: 'system',
});

export const ACTIVITY_TYPE_VALUES = Object.values(ACTIVITY_TYPE);

/** Outcome of a contact attempt. */
export const CALL_OUTCOME = Object.freeze({
  ANSWERED: 'answered',
  NO_ANSWER: 'no_answer',
  BUSY: 'busy',
  WRONG_NUMBER: 'wrong_number',
  SWITCHED_OFF: 'switched_off',
});

export const CALL_OUTCOME_VALUES = Object.values(CALL_OUTCOME);

/** How leads get spread over the sales team. */
export const DISTRIBUTION_STRATEGY = Object.freeze({
  ROUND_ROBIN: 'round_robin',   // strict rotation via an atomic cursor
  LEAST_LOADED: 'least_loaded', // whoever holds the fewest open leads
  MANUAL: 'manual',             // park in the unassigned queue
});

export const DISTRIBUTION_STRATEGY_VALUES = Object.values(DISTRIBUTION_STRATEGY);

export const NOTIFICATION_TYPE = Object.freeze({
  LEAD_ASSIGNED: 'lead_assigned',
  FOLLOW_UP_DUE: 'follow_up_due',
  LEAD_STALE: 'lead_stale',
  LEAD_ENROLLED: 'lead_enrolled',
  MENTION: 'mention',
  SYSTEM: 'system',
});

export const NOTIFICATION_TYPE_VALUES = Object.values(NOTIFICATION_TYPE);

/**
 * Advertising platforms the CRM can ingest leads from. Each one has a webhook,
 * a signature scheme, and a way to pull the answers behind a lead id.
 */
export const AD_PLATFORM = Object.freeze({
  META: 'meta',
  TIKTOK: 'tiktok',
  SNAPCHAT: 'snapchat',
});

export const AD_PLATFORM_VALUES = Object.values(AD_PLATFORM);

/** Which lead source a platform produces, given the sub-network it came from. */
export const PLATFORM_SOURCE = Object.freeze({
  [AD_PLATFORM.META]: LEAD_SOURCE.META_FACEBOOK,
  [AD_PLATFORM.TIKTOK]: LEAD_SOURCE.TIKTOK,
  [AD_PLATFORM.SNAPCHAT]: LEAD_SOURCE.SNAPCHAT,
});

/** Outcome of one row in a spreadsheet import. */
export const IMPORT_ROW_STATUS = Object.freeze({
  CREATED: 'created',
  DUPLICATE: 'duplicate',
  INVALID: 'invalid',
});

/** Hard ceiling on one import, so a stray 100k-row sheet cannot stall the API. */
export const IMPORT_MAX_ROWS = 5000;

/** UAE-facing defaults. */
export const DEFAULT_COUNTRY_CODE = '971';
export const DEFAULT_TIMEZONE = 'Asia/Dubai';
export const DEFAULT_CURRENCY = 'AED';

/**
 * Why a lead arrived incomplete.
 *
 * Deliberately a field of its own rather than another LEAD_STATUS. The
 * pipeline statuses answer "how far has the sale got", and a lead that is
 * missing a phone number has not entered the pipeline at all — folding the two
 * together would put these records into every funnel report and force a
 * transition rule for a state no agent can move out of. This way the lead sits
 * in the unassigned queue as a normal `new` lead, flagged for a human to fix.
 */
export const LEAD_DATA_ISSUE = Object.freeze({
  PHONE_MISSING: 'phone_missing',
});

export const LEAD_DATA_ISSUE_VALUES = Object.values(LEAD_DATA_ISSUE);

/** How far an inbound webhook event got. */
export const WEBHOOK_EVENT_STATUS = Object.freeze({
  RECEIVED: 'received',
  PROCESSED: 'processed',
  FAILED: 'failed',
});

export const WEBHOOK_EVENT_STATUS_VALUES = Object.values(WEBHOOK_EVENT_STATUS);

/** Graph API error code for an expired, revoked or invalid access token. */
export const META_AUTH_ERROR_CODE = 190;

/** How many times the retry job will re-attempt one failed event. */
export const WEBHOOK_MAX_ATTEMPTS = 8;

/**
 * Distribution is paused overnight, in branch-local time.
 *
 * Nobody is on shift between 1am and 7am, so a lead handed out at 3am sits
 * with an agent who is asleep while the reassignment clock runs against
 * them — they lose it before their shift starts, and the customer waits the
 * whole night either way. Leads that arrive in this window stay in the
 * unassigned queue and go out together at 7, to someone awake.
 */
export const DISTRIBUTION_QUIET_HOURS = Object.freeze({ startHour: 1, endHour: 7 });

/**
 * How long an agent has to act on a lead before it moves on.
 *
 * "Acting" means changing its status or logging a contact — opening the
 * record is not enough, or the clock would be stopped by curiosity.
 */
export const LEAD_RESPONSE_MINUTES = 10;

/**
 * How many times one lead may be passed on before it stops rotating.
 *
 * Without a ceiling a lead nobody answers circles the branch all night,
 * waking every agent in turn and arriving nowhere. After this many it waits
 * in the unassigned queue and the team leader is told, which is a person
 * deciding rather than a loop continuing.
 */
export const MAX_REASSIGNMENTS = 3;

/**
 * How long a bell notification is kept, and how many any one person keeps.
 *
 * Nothing about delivery changes: the socket still fires live, the push still
 * reaches the phone, and the bell still shows everything from the last three
 * weeks. This is only how long the record of it survives afterwards.
 *
 * Three weeks because nobody has ever scrolled a notification list back
 * further; the lead itself, its activity log and its assignment trail are the
 * permanent record, and none of them are touched by this. The per-person cap
 * is the same idea from the other end — an agent who received four hundred in
 * one afternoon reads the recent few and the rest are noise with a storage
 * bill. One such afternoon left a hundred and eighty-five thousand rows
 * behind, two thirds of the whole database, against six thousand customers.
 */
export const NOTIFICATION_KEEP_DAYS = 21;
export const NOTIFICATION_KEEP_PER_USER = 200;
