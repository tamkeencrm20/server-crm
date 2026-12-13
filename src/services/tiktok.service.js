/**
 * TikTok Lead Generation intake.
 *
 * Shaped deliberately like meta.service.js so the three platforms stay
 * comparable, but the protocols genuinely differ:
 *
 *   - TikTok signs webhooks with HMAC-SHA256 over the payload and sends the
 *     digest bare in `X-Open-Signature` — not `x-tt-signature`, and with no
 *     "sha256=" prefix. It signs the *unicode-escaped* form of the payload,
 *     which only differs from the raw bytes when an answer is not ASCII. Every
 *     Arabic name is not ASCII, so both forms are checked.
 *   - There is no GET handshake. A subscription is created by calling
 *     /subscription/subscribe/ with the app id, the app secret and the callback
 *     URL; TikTok never asks the callback to echo a challenge.
 *   - The webhook carries the answers inline under `entry[].changes`, so there
 *     is normally no second fetch. The Business API pull is a fallback, and it
 *     is per-form rather than per-lead: /lead/get/ takes an advertiser and a
 *     page, and hands back the most recent lead — there is no fetch-by-id.
 *
 * Compliance: lead data handled here is used only to answer the enquiry the
 * person submitted on Tamkeen's own ad. See docs/META_COMPLIANCE.md — the same
 * commitments apply to every network.
 */
import crypto from 'node:crypto';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import { AD_PLATFORM, LEAD_SOURCE } from '../config/constants.js';
import { resolveBranch, extractLeadIdentity, isTestValue } from './leadFields.js';
import { SETTING_KEYS, readSetting, writeSetting } from '../models/Setting.js';

const API = 'https://business-api.tiktok.com/open_api';

// ---------------------------------------------------------------------------
// Webhook security
// ---------------------------------------------------------------------------

/**
 * Rewrite every non-ASCII character as a lowercase \uXXXX escape.
 *
 * TikTok's own words: "we generate the signature using an escaped unicode
 * version of the payload, with lowercase hex digits ... if you just calculate
 * against the decoded bytes, you will end up with a different signature."
 * Whether the bytes on the wire are already escaped depends on how the sending
 * service serialised them, and for a Tamkeen form the answers are Arabic, so
 * this is the normal case rather than an edge one. Both forms are tried.
 *
 * @param {string} text
 * @returns {string}
 */
function escapeUnicode(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x80) {
      out += ch;
      continue;
    }
    // Surrogate pairs escape as two units, which is what JSON does too.
    for (let i = 0; i < ch.length; i += 1) {
      out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
    }
  }
  return out;
}

/**
 * Re-read the delivery with TikTok's ids intact.
 *
 * TikTok writes ids as bare JSON numbers nineteen digits long — a lead id like
 * 7510000000000000001. JSON.parse holds those as doubles, and anything past
 * 2^53 loses its last digits: that lead arrives as 7510000000000000000, and so
 * does the next one submitted a moment later. The unique leadgenId index then
 * treats the second person as a duplicate of the first and drops them. The
 * campaign spends, the form submits, and the customer is never called.
 *
 * So the raw text is re-read with long bare integers quoted first. Only digits
 * in value position are touched — a run inside a string keeps its quotes and
 * is skipped — and a parse failure falls back to what Express already had.
 *
 * @param {Buffer|string} rawBody
 * @param {object} fallback  the body Express parsed
 * @returns {object}
 */
export function parseBody(rawBody, fallback) {
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  if (!text) return fallback;

  try {
    // (^|[:,[{\s]) anchors the match to value position, so digits inside a
    // quoted string — a phone number, say — are left exactly as they are.
    const safe = text.replace(/([:,[{]\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"');
    return JSON.parse(safe);
  } catch {
    return fallback;
  }
}

/** Constant-time compare of two hex digests. */
function digestsMatch(expected, received) {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Verify the `X-Open-Signature` header over the payload TikTok signed.
 * @param {Buffer|string} rawBody
 * @param {string} signatureHeader
 */
export function verifySignature(rawBody, signatureHeader) {
  if (!env.TIKTOK_APP_SECRET) {
    logger.warn('TIKTOK_APP_SECRET is not set, rejecting webhook delivery');
    return false;
  }
  if (!signatureHeader) return false;

  // Accept a bare digest or a "sha256=" prefixed one; TikTok documents it bare.
  const received = signatureHeader.startsWith('sha256=')
    ? signatureHeader.slice(7)
    : signatureHeader.trim();

  const sign = (payload) =>
    crypto.createHmac('sha256', env.TIKTOK_APP_SECRET).update(payload).digest('hex');

  // The bytes as sent. Correct whenever the sender already escaped non-ASCII,
  // and correct for any all-ASCII payload.
  if (digestsMatch(sign(rawBody), received)) return true;

  // The same payload with non-ASCII escaped, which is the form TikTok's own
  // documentation describes. Only reached when the first check failed, so a
  // genuine mismatch still costs two HMACs and nothing else.
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const escaped = escapeUnicode(text);
  if (escaped !== text && digestsMatch(sign(escaped), received)) return true;

  return false;
}

/**
 * TikTok has no callback handshake: /subscription/subscribe/ authenticates with
 * the app secret in the request body and the callback is trusted from then on.
 * The GET route stays because the shared router offers one, and answering it
 * lets an operator confirm from a browser that the URL reaches us at all. It
 * gates on TIKTOK_VERIFY_TOKEN, which is ours to invent — TikTok never sends it.
 */
export function verifySubscription({ token, challenge }) {
  if (token && token === env.TIKTOK_VERIFY_TOKEN) return challenge;
  return null;
}

// ---------------------------------------------------------------------------
// Subscription
//
// TikTok has no page in its developer portal for setting a callback URL: the
// only way to register one is to POST /subscription/subscribe/ with the app id,
// the app secret, the access token and the advertiser id. Asking an operator to
// paste four secrets into a terminal to do that is how secrets end up in
// screenshots and chat logs, and it had already happened twice by the time this
// was written. The server holds all four anyway, so it makes the call itself.
// ---------------------------------------------------------------------------

/**
 * A reason worth showing. TikTok sometimes answers with a code and an empty
 * message — 40002 on a malformed auth_code does exactly that — and a blank
 * error on screen is indistinguishable from the request never happening.
 *
 * @param {object} json  TikTok's response body
 * @param {string} fallback
 */
function refusal(json, fallback) {
  const message = String(json?.message ?? '').trim();
  if (message) return message;
  return json?.code ? `${fallback} (TikTok code ${json.code})` : fallback;
}

/**
 * Read a TikTok response without losing the ends of its ids.
 *
 * Every id TikTok issues is nineteen digits and arrives as a bare JSON number,
 * which is past 2^53: res.json() silently rounds 7294007054025697382 down to
 * 7294007054025697000. parseBody was written for the webhook and should have
 * been used here too. It was not, so authorizing stored an advertiser id that
 * does not exist, and subscribing with it was answered "No permission" — true,
 * and about an account nobody owns.
 *
 * @param {Response} res
 * @returns {Promise<object>}
 */
async function readJson(res) {
  const text = await res.text();
  return parseBody(text, {});
}

/**
 * The permission a lead integration cannot work without.
 *
 * TikTok groups permissions in three levels, and leads are not a corner of
 * "Ad Account Management" or "Ads Management" as one would reasonably guess —
 * Lead Management is a first-level permission of its own, with Leads Retrieval
 * and Test Leads beneath it. An app holding every other permission in the list
 * still cannot subscribe to a single lead, and TikTok says only "No permission"
 * when it tries. That error names neither the permission nor the fix.
 *
 * A token's permissions are fixed when it is issued, so adding the scope in
 * the portal changes nothing until the app is authorized again — which is the
 * second thing the bare error fails to say.
 */
export const LEAD_MANAGEMENT_SCOPE = 12000000;

/** The scope ids the stored token carries, as learned at authorization. */
export async function tokenScopes() {
  const raw = await readSetting(SETTING_KEYS.TIKTOK_SCOPE);
  if (!raw) return [];
  return raw.split(',').map(Number).filter(Number.isFinite);
}

/**
 * Can the token we hold actually subscribe to leads?
 * @returns {Promise<boolean|null>} null when we have no scope list to judge by
 */
export async function hasLeadPermission() {
  const scopes = await tokenScopes();
  if (scopes.length === 0) return null;
  return scopes.includes(LEAD_MANAGEMENT_SCOPE);
}

/**
 * The access token, preferring the one the app obtained for itself.
 *
 * The environment variable stays supported as a fallback, but it is the
 * lesser path: a token pasted in by hand is a token that was read out, and
 * the authorize flow exists so that never has to happen.
 */
export async function accessToken() {
  return (await readSetting(SETTING_KEYS.TIKTOK_ACCESS_TOKEN)) || env.TIKTOK_ACCESS_TOKEN;
}

/** The ad account, likewise: learned at authorization, or configured. */
export async function advertiserId() {
  return (await readSetting(SETTING_KEYS.TIKTOK_ADVERTISER_ID)) || env.TIKTOK_ADVERTISER_ID;
}

/**
 * Every ad account the token reaches, newest authorization first.
 *
 * Falls back to the single configured account so a deployment that has not
 * re-authorized since this was added still subscribes the one it knows.
 *
 * @returns {Promise<string[]>}
 */
export async function advertiserIds() {
  const stored = await readSetting(SETTING_KEYS.TIKTOK_ADVERTISER_IDS);
  const ids = String(stored ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.length > 0) return ids;
  const single = await advertiserId();
  return single ? [single] : [];
}

/**
 * Trade the one-hour `auth_code` from the advertiser authorization redirect
 * for a long-term access token, and keep the result.
 *
 * The code is the only thing an operator has to carry, and it is nearly
 * harmless: single-use, and dead within the hour. The app id and secret never
 * leave the server, and the token it buys is stored rather than shown.
 *
 * The usual mistake this fixes: the redirect URL carries `auth_code=...`, it
 * looks like a credential, and it gets pasted straight into the access-token
 * setting. TikTok then answers every call with "Access token is incorrect or
 * has been revoked", which does not hint that the wrong kind of value was
 * supplied.
 *
 * @param {string} authCode  the `auth_code` query parameter from the redirect
 * @returns {Promise<{ok: boolean, advertiserIds?: string[], message?: string}>}
 */
export async function authorize(authCode) {
  if (!env.TIKTOK_APP_ID || !env.TIKTOK_APP_SECRET) {
    return { ok: false, message: 'Not configured yet — missing TIKTOK_APP_ID or TIKTOK_APP_SECRET' };
  }
  const code = String(authCode ?? '').trim();
  if (!code) return { ok: false, message: 'No auth_code supplied' };

  try {
    const res = await fetch(`${API}/${env.TIKTOK_API_VERSION}/oauth/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: env.TIKTOK_APP_ID,
        client_secret: env.TIKTOK_APP_SECRET,
        code,
      }),
    });
    const json = await readJson(res);

    if (json.code !== 0 || !json.access_token) {
      const why = refusal(json, 'TikTok would not accept that auth_code');
      logger.error(`TikTok authorize refused (${json.code}): ${why}`);
      return { ok: false, code: json.code, message: why };
    }

    await writeSetting(SETTING_KEYS.TIKTOK_ACCESS_TOKEN, json.access_token);

    // The reply lists what the token may actually do. Keeping it turns the
    // next failure from "No permission" into a sentence naming the permission
    // and the fix, before anyone presses a second button.
    const scopes = (json.scope ?? []).map(Number).filter(Number.isFinite);
    await writeSetting(SETTING_KEYS.TIKTOK_SCOPE, scopes.join(','));

    // TikTok names the ad accounts the token can reach. Taking the first saves
    // the operator looking it up, and taking it from the token guarantees the
    // two agree — a token for one account and an id for another fails later,
    // confusingly, at the first lead rather than here.
    const advertiserIds = (json.advertiser_ids ?? []).map(String);
    if (advertiserIds.length > 0) {
      // All of them, not just the first. A subscription covers one ad
      // account, so a centre running a campaign per branch out of separate
      // accounts needs one subscription each — and subscribing only the
      // first leaves the other campaigns silently undelivered while the page
      // shows green.
      await writeSetting(SETTING_KEYS.TIKTOK_ADVERTISER_IDS, advertiserIds.join(','));
      await writeSetting(SETTING_KEYS.TIKTOK_ADVERTISER_ID, advertiserIds[0]);
    }

    const canReadLeads = scopes.includes(LEAD_MANAGEMENT_SCOPE);
    logger.info(
      `TikTok authorized — token stored, ${advertiserIds.length} ad account(s): ${advertiserIds.join(', ')}` +
        (canReadLeads ? '' : ' — WITHOUT Lead Management, so leads cannot be subscribed'),
    );
    return { ok: true, advertiserIds, canReadLeads, scopes };
  } catch (err) {
    logger.error('TikTok authorize threw', err);
    return { ok: false, message: err.message };
  }
}

/** Which of the four things this needs are missing? */
async function missingSubscriptionConfig() {
  return [
    ['TIKTOK_APP_ID', env.TIKTOK_APP_ID],
    ['TIKTOK_APP_SECRET', env.TIKTOK_APP_SECRET],
    ['access token', await accessToken()],
    ['ad account', await advertiserId()],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
}

/**
 * Ask TikTok to deliver this ad account's leads to our webhook.
 *
 * Safe to call more than once: TikTok treats a repeat as the same subscription
 * rather than creating a second one, and re-running it is the normal way to
 * point an existing app at a new callback URL after a redeploy.
 *
 * @param {string} callbackUrl  the public https URL of our webhook
 * @returns {Promise<{ok: boolean, subscriptionId?: string, code?: number, message?: string}>}
 */
export async function subscribe(callbackUrl) {
  const missing = await missingSubscriptionConfig();
  if (missing.length > 0) {
    return { ok: false, message: `Not configured yet — missing ${missing.join(', ')}` };
  }
  if (!/^https:\/\//.test(callbackUrl)) {
    return { ok: false, message: `TikTok only delivers to https, and this is ${callbackUrl}` };
  }

  // Noted, not enforced. TikTok's permission table does not list
  // /subscription/subscribe/ under any scope — only /report/subscription/* —
  // so a token without Lead Management may still be allowed to subscribe, and
  // refusing here on that guess would block a setup that works. The call goes
  // out either way; the missing scope is only offered afterwards as the first
  // thing to check if TikTok says no.
  const leadScopeMissing = (await hasLeadPermission()) === false;

  const accounts = await advertiserIds();
  if (accounts.length === 0) {
    return { ok: false, message: 'No ad account on file — authorize first' };
  }

  const token = await accessToken();
  const results = [];

  for (const advertiser of accounts) {
    const body = {
      app_id: env.TIKTOK_APP_ID,
      secret: env.TIKTOK_APP_SECRET,
      subscribe_entity: 'LEAD',
      callback_url: callbackUrl,
      subscription_detail: { access_token: token, advertiser_id: advertiser },
    };

    try {
      const res = await fetch(`${API}/${env.TIKTOK_API_VERSION}/subscription/subscribe/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await readJson(res);

      if (json.code !== 0) {
        // TikTok's own wording names the field at fault, which is the whole
        // value of surfacing it rather than a generic failure.
        const why = refusal(json, 'TikTok would not register the webhook');
        logger.error(`TikTok subscribe refused for ${advertiser} (${json.code}): ${why}`);
        results.push({ advertiserId: advertiser, ok: false, code: json.code, message: why });
        continue;
      }

      const subscriptionId = json.data?.subscription_id;
      logger.info(`TikTok leads subscribed for ${advertiser} -> ${callbackUrl} (${subscriptionId})`);
      results.push({ advertiserId: advertiser, ok: true, subscriptionId });
    } catch (err) {
      logger.error(`TikTok subscribe threw for ${advertiser}`, err);
      results.push({ advertiserId: advertiser, ok: false, message: err.message });
    }
  }

  const subscribed = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  // Partial success is reported as success with the failures named, not as a
  // flat failure. One ad account refusing should not hide that three others
  // are now delivering, and it should not look like nothing happened.
  if (subscribed.length === 0) {
    const why = failed[0]?.message ?? 'TikTok would not register the webhook';
    return {
      ok: false,
      results,
      needsLeadPermission: leadScopeMissing,
      message: leadScopeMissing
        ? `${why} — and this token carries no Lead Management permission, which is the first thing to check. Add it in TikTok, then authorize again.`
        : why,
    };
  }

  return {
    ok: true,
    results,
    subscriptionId: subscribed[0].subscriptionId,
    subscribedCount: subscribed.length,
    totalCount: results.length,
    failures: failed.map((f) => `${f.advertiserId}: ${f.message}`),
  };
}

/**
 * The lead subscriptions TikTok currently holds for this app.
 *
 * Read-only, and the honest answer to "is it actually connected?" — the local
 * settings say only that we are ready to receive, not that TikTok will send.
 *
 * @returns {Promise<{ok: boolean, subscriptions?: object[], message?: string}>}
 */
export async function getSubscriptions() {
  if (!env.TIKTOK_APP_ID || !env.TIKTOK_APP_SECRET) {
    return { ok: false, message: 'Not configured yet — missing TIKTOK_APP_ID or TIKTOK_APP_SECRET' };
  }

  const query = new URLSearchParams({
    app_id: env.TIKTOK_APP_ID,
    secret: env.TIKTOK_APP_SECRET,
    subscribe_entity: 'LEAD',
    page_size: '100',
  });

  try {
    const res = await fetch(`${API}/${env.TIKTOK_API_VERSION}/subscription/get/?${query}`);
    const json = await readJson(res);

    if (json.code !== 0) return { ok: false, code: json.code, message: json.message };
    return { ok: true, subscriptions: json.data?.list ?? json.data?.subscriptions ?? [] };
  } catch (err) {
    logger.error('TikTok subscription lookup threw', err);
    return { ok: false, message: err.message };
  }
}

// ---------------------------------------------------------------------------
// Business API
// ---------------------------------------------------------------------------

/**
 * Pull the most recent lead for a form.
 *
 * Not a fetch-by-id, however much the name suggests one: /lead/get/ takes an
 * advertiser (or form library) and a page, and TikTok exposes no endpoint that
 * returns an arbitrary lead by its id. That is survivable because the webhook
 * carries the answers inline — this exists for the test-lead round trip and for
 * the rare delivery that arrives with `changes` empty. The lead id is passed in
 * only so the caller can check it got the lead it asked for.
 *
 * @param {string} [leadId]   expected lead id, for the sanity check
 * @param {object} [scope]    { pageId, advertiserId, libraryId, leadSource }
 * @returns {Promise<object|null>} an entry-shaped record, or null
 */
export async function fetchLead(leadId, scope = {}) {
  const token = await accessToken();
  if (!token) {
    logger.warn('No TikTok access token yet, cannot fetch lead details');
    return null;
  }

  const advertiser = scope.advertiserId ?? (await advertiserId());
  const leadSource = scope.leadSource ?? 'INSTANT_FORM';

  if (!advertiser && !scope.libraryId) {
    logger.warn('No TikTok ad account to fetch against — authorize the app first');
    return null;
  }
  if (leadSource === 'INSTANT_FORM' && !scope.pageId) {
    logger.warn(`No TikTok page id on lead ${leadId}, cannot fetch its answers`);
    return null;
  }

  const query = new URLSearchParams({ lead_source: leadSource });
  if (advertiser) query.set('advertiser_id', String(advertiser));
  if (scope.libraryId) query.set('library_id', String(scope.libraryId));
  if (scope.pageId) query.set('page_id', String(scope.pageId));

  const url = `${API}/${env.TIKTOK_API_VERSION}/lead/get/?${query}`;

  try {
    const res = await fetch(url, { headers: { 'Access-Token': token } });
    const body = await readJson(res);

    // TikTok answers 200 with a non-zero `code` on failure rather than an HTTP error.
    if (!res.ok || body.code !== 0) {
      logger.error(`TikTok lead fetch failed for ${leadId}: ${body.message ?? res.status}`);
      return null;
    }

    const { lead_data: leadData, meta_data: metaData } = body.data ?? {};
    if (!leadData) return null;

    // Refuse a lead that is not the one asked for rather than filing someone
    // else's answers under this id: the endpoint returns the newest lead for
    // the form, and between the webhook and this call another may have landed.
    if (leadId && metaData?.lead_id && String(metaData.lead_id) !== String(leadId)) {
      logger.warn(
        `TikTok returned lead ${metaData.lead_id} when ${leadId} was asked for, dropping it`,
      );
      return null;
    }

    // Flattened into the entry shape the mapper already reads, so one mapper
    // covers both the webhook and this path.
    return { ...(metaData ?? {}), id: metaData?.lead_id ?? leadId, lead_data: leadData };
  } catch (err) {
    logger.error(`TikTok lead fetch threw for ${leadId}`, err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/**
 * TikTok states the time two different ways and neither carries a zone.
 *
 * The webhook sends an epoch in seconds; /lead/get/ sends "2025-01-01 00:00:01",
 * documented as UTC+0. Handing that string to `new Date` reads it as local time,
 * which on a Dubai server files every lead four hours early — so the zone is
 * spelled out rather than left to the runtime.
 *
 * @param {string|number} [raw]
 * @returns {Date}
 */
function parseCreateTime(raw) {
  if (raw === undefined || raw === null || raw === '') return new Date();
  if (Number.isFinite(Number(raw))) return new Date(Number(raw) * 1000);

  const text = String(raw).trim();
  const plain = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text);
  const parsed = new Date(plain ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * Does this record carry TikTok's test-lead placeholders in its campaign or ad
 * names? /page/lead/mock/create/ fills every one of them with "test lead:
 * dummy data for ...", whatever the form itself asks.
 *
 * @param {object} lead
 * @returns {boolean}
 */
function hasPlaceholderNames(lead = {}) {
  return [lead.campaign_name, lead.adgroup_name, lead.ad_name, lead.page_name].some(isTestValue);
}

/**
 * The Instant Forms under the authorized ad account.
 *
 * GET /page/get/ with business_type LEAD_GEN, which is how the documentation
 * says to find a form's page_id. Only published forms can receive a lead, so
 * the draft ones are marked rather than hidden: a form missing from the list
 * is a question, a form shown as a draft is an answer.
 *
 * @returns {Promise<{ok: boolean, forms?: Array<{pageId: string, title: string, published: boolean}>, message?: string}>}
 */
export async function leadForms() {
  const token = await accessToken();
  const advertiser = await advertiserId();
  if (!token) return { ok: false, message: 'Not authorized yet — authorize with an auth_code first' };
  if (!advertiser) return { ok: false, message: 'No ad account on file — authorize again to pick one up' };

  try {
    const url = new URL(`${API}/${env.TIKTOK_API_VERSION}/page/get/`);
    url.searchParams.set('advertiser_id', advertiser);
    url.searchParams.set('business_type', 'LEAD_GEN');
    url.searchParams.set('page_size', '100');

    const res = await fetch(url, { headers: { 'Access-Token': token } });
    const json = await readJson(res);
    if (json.code !== 0) {
      const why = refusal(json, 'TikTok would not list the forms');
      logger.error(`TikTok page/get refused (${json.code}): ${why}`);
      return { ok: false, code: json.code, message: why };
    }

    const forms = (json.data?.list ?? []).map((page) => ({
      pageId: String(page.page_id ?? ''),
      title: String(page.title ?? '').trim() || 'Untitled form',
      published: page.status === 'PUBLISHED',
    }));
    return { ok: true, forms: forms.filter((f) => f.pageId) };
  } catch (error) {
    logger.error(`TikTok page/get failed: ${error.message}`);
    return { ok: false, message: error.message };
  }
}

/**
 * Put a test lead through the real delivery path.
 *
 * This is TikTok's own end-to-end test: it creates a lead that travels the
 * same route a real one does, webhook included, so a working button proves
 * the whole chain rather than one link of it. Previewing a form in Ads
 * Manager does not, which is why "I sent a test and nothing arrived" is not
 * by itself evidence of a fault.
 *
 * A form holds one test lead at a time, so pressing twice would otherwise
 * fail on the second press. The existing one is cleared first, which makes
 * the button repeatable — the property that makes it worth having.
 *
 * @param {string} pageId  the Instant Form to submit against
 * @returns {Promise<{ok: boolean, leadId?: string, replaced?: boolean, message?: string}>}
 */
export async function createTestLead(pageId) {
  const token = await accessToken();
  const advertiser = await advertiserId();
  const page = String(pageId ?? '').trim();
  if (!token) return { ok: false, message: 'Not authorized yet — authorize with an auth_code first' };
  if (!advertiser) return { ok: false, message: 'No ad account on file — authorize again to pick one up' };
  if (!page) return { ok: false, message: 'Pick a form first' };

  const headers = { 'Access-Token': token, 'Content-Type': 'application/json' };
  const version = env.TIKTOK_API_VERSION;

  try {
    // Clear the form's existing test lead, if it has one.
    let replaced = false;
    const existingUrl = new URL(`${API}/${version}/page/lead/mock/get/`);
    existingUrl.searchParams.set('advertiser_id', advertiser);
    existingUrl.searchParams.set('page_id', page);
    const existingRes = await fetch(existingUrl, { headers: { 'Access-Token': token } });
    const existing = await readJson(existingRes);
    const existingId = existing.data?.lead_data?.lead_id ?? existing.data?.lead_id;
    if (existing.code === 0 && existingId) {
      await fetch(`${API}/${version}/page/lead/mock/delete/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ advertiser_id: advertiser, lead_id: String(existingId) }),
      });
      replaced = true;
    }

    const res = await fetch(`${API}/${version}/page/lead/mock/create/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ advertiser_id: advertiser, page_id: page, lead_source: 'INSTANT_FORM' }),
    });
    const json = await readJson(res);
    if (json.code !== 0) {
      const why = refusal(json, 'TikTok would not create a test lead');
      logger.error(`TikTok mock/create refused (${json.code}): ${why}`);
      return { ok: false, code: json.code, message: why };
    }

    const leadId = String(json.data?.lead_data?.lead_id ?? json.data?.lead_id ?? '');
    logger.info(`TikTok test lead created on form ${page}: ${leadId || '(no id returned)'}`);
    return { ok: true, leadId, replaced };
  } catch (error) {
    logger.error(`TikTok mock/create failed: ${error.message}`);
    return { ok: false, message: error.message };
  }
}

/**
 * The branch a TikTok Instant Form belongs to.
 *
 * Tamkeen runs a form per branch, so the form is what says Ajman or Dubai —
 * not the campaign name, which gets renamed, and not the ad account, which
 * may hold several branches.
 *
 * Two ways, in order:
 *
 *  1. TIKTOK_FORM_BRANCHES, a JSON object of page id to branch, for when the
 *     form's name says nothing useful.
 *  2. The form's own name. A centre that names a form "تسجيل — عجمان" has
 *     already written the mapping down, and making them repeat it in an
 *     environment variable is a second place to keep correct.
 *
 * Both are matched the way a form answer is — by code, name or city, in
 * either language — so "عجمان" and "ajman" are the same answer.
 *
 * Returns null rather than a guess: an unassigned lead is recoverable, a lead
 * sent to the wrong emirate is a wasted call and an annoyed customer.
 *
 * @param {string} [pageId]
 * @param {string} [pageName]
 * @returns {Promise<{branch: object, via: string}|null>}
 */
export async function branchForForm(pageId, pageName) {
  const configured = pageId ? env.tiktokFormBranches[String(pageId)] : undefined;
  if (configured) {
    const branch = await resolveBranch(configured);
    if (branch) return { branch, via: 'TIKTOK_FORM_BRANCHES' };
    logger.warn(
      `TIKTOK_FORM_BRANCHES maps form ${pageId} to "${configured}", which matches no active branch`,
    );
  }

  if (pageName) {
    const branch = await resolveBranch(pageName);
    if (branch) return { branch, via: 'form name' };
  }

  return null;
}

/**
 * Turn a TikTok lead record into the draft shape the Lead model expects.
 *
 * @param {object} lead      the lead object from the webhook or the API
 * @param {object} envelope  ids carried on the webhook wrapper
 * @returns {Promise<object>} draft lead payload
 */
export async function mapLeadToDraft(lead = {}, envelope = {}) {
  // `changes` is what the webhook actually sends: [{ field, value }]. The rest
  // are shapes TikTok has used elsewhere, kept so a Business API record or an
  // older delivery still maps rather than arriving blank.
  const answers =
    lead.changes ?? lead.lead_data ?? lead.field_data ?? lead.form_data ?? lead.answers ?? lead.fields ?? {};
  const identity = await extractLeadIdentity(answers);

  const leadId = String(lead.lead_id ?? lead.id ?? envelope.leadId ?? '');
  const createdRaw = lead.create_time ?? lead.created_time ?? envelope.createTime;

  const formId = lead.page_id ?? lead.form_id ?? envelope.pageId;
  const formName = lead.page_name ?? lead.form_name ?? envelope.pageName;

  // The form decides, not the customer's answer.
  //
  // The answer was tried first until a campaign for one branch started
  // delivering to the other: the form asks which emirate someone is in, a
  // customer who lives in Dubai taps an Ajman ad and answers Dubai, and the
  // lead leaves the branch that paid for it. Where a person lives is not
  // which branch is running the campaign.
  //
  // Their answer is still kept on branchRaw, so an agent can see it and move
  // the lead by hand when they really do want the other branch.
  const matched = await branchForForm(formId, formName);
  let branch = matched?.branch?._id;
  let branchVia = matched?.via;

  return {
    fullName: identity.fullName,
    phone: identity.phone,
    email: identity.email,
    courseRaw: identity.courseRaw,
    branchRaw: identity.branchRaw,
    countryRaw: identity.countryRaw,
    branch,
    // Carried through the way Meta's mapper does. Without it, TikTok's own
    // end-to-end test lead — the one /page/lead/mock/create/ makes — is filed
    // as a real enquiry and handed to a sales agent to ring. They would be
    // calling "Jane Doe" on 8001000000.
    //
    // The campaign and ad names are checked as well as the answers, because
    // TikTok's test lead fills those with placeholders unconditionally while
    // leaving name and phone looking plausible. A form that only asks for a
    // name and a number would otherwise have nothing to give it away.
    isTest: identity.isTest || hasPlaceholderNames(lead),
    source: LEAD_SOURCE.TIKTOK,
    meta: {
      network: AD_PLATFORM.TIKTOK,
      // Namespaced so a TikTok id can never collide with a Meta one in the
      // unique index that guards against duplicate delivery.
      leadgenId: leadId ? `tiktok:${leadId}` : undefined,
      formId,
      formName,
      // Recorded so a lead in the wrong branch can be traced to the rule that
      // put it there, instead of being argued about.
      branchVia,
      adId: lead.ad_id ?? envelope.adId,
      adName: lead.ad_name,
      campaignId: lead.campaign_id,
      campaignName: lead.campaign_name,
      adsetId: lead.adgroup_id,
      adsetName: lead.adgroup_name,
      createdTime: parseCreateTime(createdRaw),
      rawFields: identity.answers,
    },
  };
}

/** Everything the admin settings page needs to show about this integration. */
export async function integrationStatus() {
  const [token, advertiser] = await Promise.all([accessToken(), advertiserId()]);

  return {
    platform: AD_PLATFORM.TIKTOK,
    appIdConfigured: Boolean(env.TIKTOK_APP_ID),
    appSecretConfigured: Boolean(env.TIKTOK_APP_SECRET),
    verifyTokenConfigured: Boolean(env.TIKTOK_VERIFY_TOKEN),
    accessTokenConfigured: Boolean(token),
    advertiserConfigured: Boolean(advertiser),
    // Which of the two routes the token came by, so the page can say whether
    // the app holds its own authorization or is leaning on a pasted value.
    authorized: Boolean(await readSetting(SETTING_KEYS.TIKTOK_ACCESS_TOKEN)),
    // true, false, or null when the token predates scope recording.
    leadPermission: await hasLeadPermission(),
    // The ids themselves. Not secret, and the only way to see what the token
    // was actually issued with — the portal shows what the app asks for, which
    // is not always what a given token ended up carrying.
    scopes: await tokenScopes(),
    apiVersion: env.TIKTOK_API_VERSION,
    webhookPath: '/api/tiktok/webhook',
    signatureHeader: 'X-Open-Signature',
  };
}
