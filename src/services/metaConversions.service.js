import crypto from 'node:crypto';
import MetaConversionEvent, { CAPI_STATUS } from '../models/MetaConversionEvent.js';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import { LEAD_STATUS, AD_PLATFORM } from '../config/constants.js';
import { normalizePhone } from '../utils/phone.js';

const GRAPH = 'https://graph.facebook.com';

/**
 * Sending lead stages back to Meta, so a campaign can be judged by what the
 * leads became rather than by how many of them there were.
 *
 * Meta's lead ads deliver a name and a number and then hear nothing. From Ads
 * Manager a campaign that filled the classroom and a campaign that produced
 * fifty wrong numbers look the same: same cost per lead, same volume, no way
 * to tell them apart and no way for Meta to find more of the people who
 * actually enrolled. This closes that loop.
 *
 * Built to Meta's Conversions API for CRM specification, which is stricter
 * than the ordinary Conversions API in ways that are easy to get wrong and
 * silent when you do:
 *
 *   - `action_source` must be `system_generated` and `custom_data.event_source`
 *     must be `crm`. An otherwise valid event missing these is accepted, shows
 *     up in Events Manager, and is never counted for the integration.
 *   - `user_data.lead_id` must be Meta's own 15–17 digit lead id, unhashed.
 *     Anything else is rejected outright.
 *   - Every stage must be reported, the raw lead included, and the history
 *     rather than the latest state.
 *   - Nothing older than seven days is accepted, and an event stamped before
 *     the form was submitted is discarded.
 */

/** Meta rejects anything older than this, and warns against faking the date. */
const MAX_BACKFILL_DAYS = 7;

/**
 * Batch size.
 *
 * Meta allows a thousand per call and discards the entire batch if any one
 * row is bad. Fifty keeps one unexpected row from costing the other 950 and
 * still clears a busy day in a handful of calls.
 */
const BATCH = 50;

/** Give up after this many tries, so one poisoned row cannot block the queue. */
const MAX_ATTEMPTS = 6;

/**
 * The centre's funnel, in the words the media buyer will see in Events Manager
 * and pick from when setting a campaign to optimise for conversion leads.
 *
 * Meta treats these as free text and learns the shape of the funnel from the
 * volumes at each stage, so the names matter only in that they must be stable
 * and must mean the same thing every time.
 *
 * `follow_up` is deliberately absent. It is a scheduling state, not a step
 * towards a sale — a lead can sit in it for weeks and bounce in and out of it —
 * and reporting it as a funnel stage would tell Meta a lead progressed when
 * nothing about their intent changed.
 */
export const RAW_LEAD_STAGE = 'Raw Lead';

const STAGE_FOR_STATUS = Object.freeze({
  [LEAD_STATUS.CONTACTED]: 'Contacted',
  [LEAD_STATUS.INTERESTED]: 'Qualified Lead',
  [LEAD_STATUS.ENROLLED]: 'Converted',
  [LEAD_STATUS.NOT_INTERESTED]: 'Disqualified',
  [LEAD_STATUS.NO_RESPONSE]: 'Unreachable',
  [LEAD_STATUS.CLOSED]: 'Disqualified',
});

/** True when this is configured enough to send anything at all. */
export const capiConfigured = () => env.metaCapiConfigured;

/**
 * Which dataset a page's leads belong to.
 *
 * The centre's two branches advertise from two separate business accounts,
 * and a dataset belongs to one account. A lead id minted by one account means
 * nothing to the other's dataset — and this is the integration's worst way to
 * fail, because Meta answers 200, the event appears in Events Manager, and it
 * is attached to no campaign. Everything on our side reports success while
 * the number the media buyer came for is never produced.
 *
 * So where a page is not mapped and a map exists, the event is retired rather
 * than sent somewhere it cannot count. Sending it to the wrong account is not
 * the safer of the two mistakes: it is the one nobody would ever notice.
 *
 * With no map configured at all, everything goes to META_DATASET_ID, which is
 * the single-account setup this started as.
 */
export function datasetForPage(pageId) {
  const map = env.metaPageDatasets;
  if (Object.keys(map).length === 0) return env.META_DATASET_ID || null;
  if (!pageId) return null;
  return map[String(pageId)] ?? null;
}

/**
 * The token that may write to a dataset.
 *
 * Issued by the business that owns it, so two datasets in two accounts cannot
 * share one. META_CAPI_TOKEN remains the fallback, which keeps a
 * single-account setup working with nothing new configured.
 */
export const tokenForDataset = (datasetId) =>
  env.metaDatasetTokens[String(datasetId)] ?? env.META_CAPI_TOKEN ?? null;

/**
 * Is this a lead Meta can match?
 *
 * Only leads that came from a Meta lead ad qualify. A spreadsheet row marked
 * "from Facebook" has no Meta lead id, and TikTok and Snapchat ids are
 * namespaced by the services that wrote them — sending either is an event
 * Meta rejects, and a volume of them is an alert on the account.
 *
 * The digit check is not belt and braces: the seeded and simulated leads this
 * project runs on locally carry ids like `meta:sim_1790196026179`, which are
 * exactly the shape that would quietly poison a real integration.
 */
export function isMetaLeadAd(lead) {
  const id = lead?.meta?.leadgenId;
  return lead?.meta?.network === AD_PLATFORM.META && typeof id === 'string' && /^\d{15,17}$/.test(id);
}

/** SHA-256 of a normalised value, which is how Meta expects contact details. */
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const hashedEmail = (email) => {
  const clean = String(email ?? '').trim().toLowerCase();
  return clean ? sha256(clean) : null;
};

/**
 * Hashed phone, digits only with the country code and no leading plus — which
 * is the shape normalizePhone already produces for this centre.
 */
const hashedPhone = (phone) => {
  const digits = normalizePhone(phone);
  return digits ? sha256(digits) : null;
};

/**
 * Record that a lead reached a stage.
 *
 * Writes a row and returns; it never waits on Meta. A sales agent pressing
 * "interested" should not be held up by an ad network, and must not see their
 * change fail because one was unreachable.
 *
 * Silently does nothing for a lead Meta cannot match, which is most of them.
 */
export async function recordStage(lead, eventName, when = new Date()) {
  if (!isMetaLeadAd(lead)) return null;

  /*
    Never before the form was submitted.

    Meta discards an event stamped earlier than the lead itself, and the
    clocks involved are not the same clock: the webhook can be processed in
    the same second the form was filled, and a lead created by a backfill can
    carry a generation time later than the row's own timestamps.
  */
  const generatedAt = lead.meta?.createdTime ? new Date(lead.meta.createdTime) : null;
  let at = when instanceof Date ? when : new Date(when);
  if (generatedAt && at <= generatedAt) at = new Date(generatedAt.getTime() + 1000);

  /*
    An upsert rather than an insert, so one lead owes one event per stage
    however many times it passes through that stage.

    Deliberately not left to the unique index. Production connects with
    autoIndex off — the comment in db.js promises a migration that creates
    them instead, and there is no such migration in this repository — so a
    schema index cannot be assumed to exist on the server that matters. The
    index is still declared, and still does the work under concurrency where
    it has been built, but correctness does not rest on it.

    $setOnInsert throughout: a stage already recorded keeps the time it first
    happened, and a stage already sent is not quietly moved back to pending.
  */
  try {
    const res = await MetaConversionEvent.updateOne(
      { leadgenId: lead.meta.leadgenId, eventName },
      {
        $setOnInsert: {
          lead: lead._id,
          leadgenId: lead.meta.leadgenId,
          pageId: lead.meta.pageId ?? undefined,
          eventName,
          eventTime: at,
          status: CAPI_STATUS.PENDING,
          attempts: 0,
        },
      },
      { upsert: true },
    );
    return res.upsertedId ? { _id: res.upsertedId } : null;
  } catch (err) {
    // The unique index, where it exists, racing another writer to the same
    // stage. The other writer won; there is nothing left to do.
    if (err?.code === 11000) return null;
    logger.error('Could not record a lead stage for Meta', err);
    return null;
  }
}

/** The raw lead stage, owed for every Meta lead the moment it arrives. */
export const recordRawLead = (lead) =>
  recordStage(lead, RAW_LEAD_STAGE, lead.createdAt ?? new Date());

/** The stage a status means, or null for a status that is not one. */
export const stageForStatus = (status) => STAGE_FOR_STATUS[status] ?? null;

/**
 * Record a status change, when that status is a funnel stage.
 *
 * Always a promise, including for the statuses that are not stages. Its one
 * caller attaches a .catch so an ad network can never break a status change,
 * and returning a bare null would make that .catch the thing that broke it.
 */
export async function recordStatusChange(lead, status, when) {
  const stage = stageForStatus(status);
  return stage ? recordStage(lead, stage, when) : null;
}

/**
 * Turn one queued row into the object Meta's CRM specification asks for.
 *
 * Exported so the shape can be asserted against the published example without
 * a network call or a token.
 */
export function buildEvent(row, lead) {
  const user = { lead_id: row.leadgenId };

  // Hashed, and only ever hashed. Both are optional on top of the lead id,
  // and both improve the match, so they are sent when the lead has them.
  const em = hashedEmail(lead?.email);
  const ph = hashedPhone(lead?.phone);
  if (em) user.em = [em];
  if (ph) user.ph = [ph];

  return {
    event_name: row.eventName,
    event_time: Math.floor(new Date(row.eventTime).getTime() / 1000),
    action_source: 'system_generated',
    user_data: user,
    custom_data: {
      lead_event_source: env.META_CAPI_SOURCE_NAME,
      event_source: 'crm',
    },
  };
}

/**
 * Serialise the request body, with `lead_id` as a bare JSON number.
 *
 * Meta's specification shows the lead id unquoted, and a 17-digit id is larger
 * than JavaScript can hold in a number without losing its last digits — which
 * would turn a valid id into a rejected one in a way nothing would report. So
 * it is carried as a string all the way through and unquoted here, which is
 * safe precisely because isMetaLeadAd has already proved it is 15 to 17
 * digits and nothing else.
 */
export function serialiseBody(events, testEventCode) {
  const body = { data: events, ...(testEventCode ? { test_event_code: testEventCode } : {}) };
  return JSON.stringify(body).replace(/"lead_id":"(\d{15,17})"/g, '"lead_id":$1');
}

/**
 * Post one batch and record what Meta said about it.
 *
 * The whole batch shares a fate: Meta discards all of it if any row is
 * malformed, so every row in a failed batch is marked failed and retried,
 * and only a clean response marks them sent.
 */
async function sendBatch(rows, leadsById, { datasetId, token }) {
  const events = rows.map((row) => buildEvent(row, leadsById.get(String(row.lead))));
  const url = `${GRAPH}/${env.META_GRAPH_VERSION}/${datasetId}/events`;
  const now = new Date();
  const ids = rows.map((r) => r._id);

  let res;
  let payload;
  try {
    res = await fetch(`${url}?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: serialiseBody(events, env.META_CAPI_TEST_CODE),
    });
    payload = await res.json().catch(() => ({}));
  } catch (err) {
    await MetaConversionEvent.updateMany(
      { _id: { $in: ids } },
      {
        $set: { status: CAPI_STATUS.FAILED, lastAttemptAt: now, lastError: err.message },
        $inc: { attempts: 1 },
      },
    );
    logger.error(`Could not reach the Conversions API for dataset ${datasetId}`, err);
    return { sent: 0, failed: rows.length };
  }

  if (!res.ok || payload?.error) {
    const message = payload?.error?.message ?? `HTTP ${res.status}`;
    await MetaConversionEvent.updateMany(
      { _id: { $in: ids } },
      {
        $set: {
          status: CAPI_STATUS.FAILED,
          lastAttemptAt: now,
          lastError: message.slice(0, 500),
          lastErrorCode: payload?.error?.code,
        },
        $inc: { attempts: 1 },
      },
    );
    logger.error(`Conversions API refused ${rows.length} events for dataset ${datasetId}: ${message}`);
    return { sent: 0, failed: rows.length };
  }

  await MetaConversionEvent.updateMany(
    { _id: { $in: ids } },
    {
      $set: { status: CAPI_STATUS.SENT, sentAt: now, lastAttemptAt: now, lastError: undefined },
      $inc: { attempts: 1 },
    },
  );
  return { sent: rows.length, failed: 0 };
}

/**
 * Send everything owed.
 *
 * Oldest first, because the order the stages happened in is the funnel Meta
 * is being taught. Rows too old to be accepted are retired rather than
 * retried forever, and so are rows that have failed too many times — a single
 * bad row must never become a queue that stops moving.
 */
export async function flushConversionEvents({ limit = 500 } = {}) {
  if (!capiConfigured()) return { skipped: 'not configured' };

  const cutoff = new Date(Date.now() - MAX_BACKFILL_DAYS * 24 * 60 * 60 * 1000);

  const tooOld = await MetaConversionEvent.updateMany(
    { status: { $in: [CAPI_STATUS.PENDING, CAPI_STATUS.FAILED] }, eventTime: { $lt: cutoff } },
    {
      $set: {
        status: CAPI_STATUS.SKIPPED,
        skippedReason: `Older than ${MAX_BACKFILL_DAYS} days; Meta would discard it`,
      },
    },
  );

  const exhausted = await MetaConversionEvent.updateMany(
    { status: CAPI_STATUS.FAILED, attempts: { $gte: MAX_ATTEMPTS } },
    { $set: { status: CAPI_STATUS.SKIPPED, skippedReason: `Gave up after ${MAX_ATTEMPTS} attempts` } },
  );

  const rows = await MetaConversionEvent.find({
    status: { $in: [CAPI_STATUS.PENDING, CAPI_STATUS.FAILED] },
    attempts: { $lt: MAX_ATTEMPTS },
    eventTime: { $gte: cutoff },
  })
    .sort({ eventTime: 1 })
    .limit(limit)
    .lean();

  if (rows.length === 0) {
    return { sent: 0, failed: 0, retired: tooOld.modifiedCount + exhausted.modifiedCount };
  }

  // One read for the contact details the whole run needs, rather than one per
  // event: a backlog of a thousand should not be a thousand round trips.
  const { default: Lead } = await import('../models/Lead.js');
  const leads = await Lead.find({ _id: { $in: rows.map((r) => r.lead) } })
    .select('email phone')
    .lean();
  const leadsById = new Map(leads.map((l) => [String(l._id), l]));

  /*
    Sorted by destination before anything is sent.

    A batch goes to one dataset with one token, so two branches cannot share
    one. Rows whose page maps nowhere are retired here rather than sent: see
    datasetForPage for why the wrong account is the worse mistake.
  */
  const byDataset = new Map();
  const unroutable = [];
  for (const row of rows) {
    const datasetId = datasetForPage(row.pageId);
    const token = datasetId ? tokenForDataset(datasetId) : null;
    if (!datasetId || !token) {
      unroutable.push({ row, datasetId });
      continue;
    }
    const key = `${datasetId}`;
    if (!byDataset.has(key)) byDataset.set(key, { datasetId, token, rows: [] });
    byDataset.get(key).rows.push(row);
  }

  if (unroutable.length > 0) {
    await MetaConversionEvent.updateMany(
      { _id: { $in: unroutable.map((u) => u.row._id) } },
      {
        $set: {
          status: CAPI_STATUS.SKIPPED,
          skippedReason: unroutable[0].datasetId
            ? 'No access token configured for this page\'s dataset'
            : 'This page is not mapped to a dataset, and the wrong account would not count',
        },
      },
    );
    logger.warn(
      `Conversions API: ${unroutable.length} event(s) had nowhere to go — ` +
        `pages ${[...new Set(unroutable.map((u) => u.row.pageId ?? 'unknown'))].join(', ')}`,
    );
  }

  let sent = 0;
  let failed = 0;
  for (const { datasetId, token, rows: group } of byDataset.values()) {
    for (let i = 0; i < group.length; i += BATCH) {
      const result = await sendBatch(group.slice(i, i + BATCH), leadsById, { datasetId, token });
      sent += result.sent;
      failed += result.failed;
      // A refused batch is usually refused for a reason that applies to the
      // next one too — an expired token above all. Give up on this dataset
      // and move to the next, rather than spending its backlog against a
      // dead credential. One account's expired token must not stop the other.
      if (result.failed > 0) break;
    }
  }

  if (sent > 0 || failed > 0) {
    logger.info(
      `Conversions API: ${sent} events sent, ${failed} failed, ` +
        `across ${byDataset.size} dataset(s)`,
    );
  }
  return {
    sent,
    failed,
    unroutable: unroutable.length,
    retired: tooOld.modifiedCount + exhausted.modifiedCount,
  };
}

/** What the media buyer needs to know: is the loop closed, and since when. */
export async function conversionEventHealth() {
  const [byStatus, lastSent, lastFailure] = await Promise.all([
    MetaConversionEvent.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    MetaConversionEvent.findOne({ status: CAPI_STATUS.SENT }).sort({ sentAt: -1 }).select('sentAt eventName').lean(),
    MetaConversionEvent.findOne({ status: CAPI_STATUS.FAILED }).sort({ lastAttemptAt: -1 }).select('lastAttemptAt lastError lastErrorCode').lean(),
  ]);

  /*
    Per page as well as in total.

    With two accounts a single set of totals hides the failure that matters:
    one branch's token expires, its events stop, and the other branch's
    traffic keeps the headline figures healthy. The media buyer would see a
    working integration and a campaign quietly going unoptimised.
  */
  const perPage = await MetaConversionEvent.aggregate([
    { $group: { _id: { pageId: '$pageId', status: '$status' }, n: { $sum: 1 } } },
  ]);

  const routes = new Map();
  for (const row of perPage) {
    const pageId = row._id.pageId ?? null;
    const key = String(pageId);
    if (!routes.has(key)) {
      routes.set(key, {
        pageId,
        datasetId: datasetForPage(pageId),
        branch: pageId ? (env.metaPageBranches[String(pageId)] ?? null) : null,
        sent: 0,
        pending: 0,
        failed: 0,
        skipped: 0,
      });
    }
    const r = routes.get(key);
    if (row._id.status in r) r[row._id.status] = row.n;
  }

  const counts = Object.fromEntries(byStatus.map((r) => [r._id, r.n]));
  return {
    configured: capiConfigured(),
    datasetId: env.META_DATASET_ID ? String(env.META_DATASET_ID) : null,
    datasetCount: new Set([
      ...Object.values(env.metaPageDatasets),
      ...(env.META_DATASET_ID ? [env.META_DATASET_ID] : []),
    ]).size,
    routes: [...routes.values()].sort((a, b) => b.sent + b.failed - (a.sent + a.failed)),
    testMode: Boolean(env.META_CAPI_TEST_CODE),
    counts: {
      pending: counts.pending ?? 0,
      sent: counts.sent ?? 0,
      failed: counts.failed ?? 0,
      skipped: counts.skipped ?? 0,
    },
    lastSentAt: lastSent?.sentAt ?? null,
    lastStageSent: lastSent?.eventName ?? null,
    lastError: lastFailure
      ? { at: lastFailure.lastAttemptAt, message: lastFailure.lastError, code: lastFailure.lastErrorCode ?? null }
      : null,
  };
}
