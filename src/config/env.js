import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),

  MONGO_URI: z.string().min(1, 'MONGO_URI is required'),

  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET must be at least 16 characters'),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 characters'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),

  // Comma-separated list of allowed browser origins.
  CORS_ORIGINS: z.string().default('http://localhost:5173'),

  // Meta Lead Ads — optional until the Business account is wired up.
  META_APP_SECRET: z.string().optional(),

  /**
   * Every app secret that may sign a delivery, as a JSON array. A second
   * Facebook app signs with its own secret, and the webhook cannot know which
   * app sent a request until the signature is checked — so each configured
   * secret is tried. META_APP_SECRET stays valid and is folded in, so an
   * existing single-app setup keeps working untouched.
   */
  META_APP_SECRETS: z.string().optional(),
  META_VERIFY_TOKEN: z.string().optional(),
  META_PAGE_ACCESS_TOKEN: z.string().optional(),
  /*
    The Graph version every Meta call is made against, inbound and outbound.

    Meta guarantees a version for two years and then stops honouring it — and
    does not fail the call, it quietly serves the next usable version instead.
    So an out-of-date default is not an outage anyone notices; it is the
    integration behaving like a version nobody chose. The Conversions API
    guide is blunter still: events sent against a deprecated version may be
    discarded.

    v21.0 expired on 21 January 2027. v27.0 is current, and is the version
    Events Manager writes into the endpoint it generates for this account.
  */
  META_GRAPH_VERSION: z.string().default('v27.0'),

  /**
   * A page access token belongs to one page, so a single token cannot fetch
   * leads from both branches: Dubai's leads would fail with the Ajman token.
   * JSON of {"<page_id>": "<token>"}, falling back to META_PAGE_ACCESS_TOKEN
   * for any page not listed.
   */
  META_PAGE_TOKENS: z.string().optional(),

  /**
   * Which branch each Facebook page belongs to, as {"<page_id>": "<code>"}.
   * The forms do not all ask which branch the person wants — and must not,
   * since the Ajman form asks for a country instead — so the page the lead
   * came from is the reliable answer.
   */
  META_PAGE_BRANCHES: z.string().optional(),

  /*
    Telling Meta what became of each lead.

    Without this the loop is open: Meta delivers a name and a number and never
    learns whether the centre reached them, whether they were interested, or
    whether they enrolled. From Ads Manager every campaign then looks alike,
    and the media buyer is comparing cost per lead when the question is cost
    per student.

    Separate from the page tokens above. Those read leads out of a page; this
    one writes events to a dataset, and is generated in Events Manager under
    the dataset's own Conversions API section.
  */

  /** The dataset (formerly pixel) id the CRM events belong to. */
  META_DATASET_ID: z.string().optional(),

  /**
   * Which dataset each Facebook page's leads belong to, as
   * {"<page_id>": "<dataset_id>"}.
   *
   * The centre's two branches advertise from two separate business accounts,
   * and a dataset belongs to one of them. A lead id minted by Dubai's ad
   * account means nothing to Ajman's dataset — Meta takes the event and
   * cannot attach it to any campaign, which is the integration's worst
   * failure because it reports as success.
   *
   * Only needed where a second account exists. Left unset, every event goes
   * to META_DATASET_ID as before.
   */
  META_PAGE_DATASETS: z.string().optional(),

  /**
   * The access token for each dataset, as {"<dataset_id>": "<token>"}.
   *
   * A token is issued by the business that owns the dataset, so two datasets
   * in two accounts cannot share one. META_CAPI_TOKEN stays the fallback for
   * any dataset not listed here.
   */
  META_DATASET_TOKENS: z.string().optional(),

  /** The dataset's Conversions API access token. */
  META_CAPI_TOKEN: z.string().optional(),

  /**
   * A test code from the Test Events tab. Set it and events land there
   * instead of counting, which is how the connection is proved without
   * teaching the model anything. Leave it unset in production.
   */
  META_CAPI_TEST_CODE: z.string().optional(),

  /** The name Events Manager shows against these events. */
  META_CAPI_SOURCE_NAME: z.string().default('Tamkeen CRM'),

  /**
   * Off by default, so a deploy that happens to carry a token cannot start
   * sending events at an account nobody has set up to receive them.
   */
  META_CAPI_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  TIKTOK_FORM_BRANCHES: z.string().optional(),

  /**
   * Where this server is reachable from the public internet, without a
   * trailing slash — "https://server-crm-production-xxxx.up.railway.app".
   *
   * Only needed to tell an ad network where to deliver webhooks. Left unset,
   * the network is given the host off the registering request, which behind
   * Railway's proxy is already the right one; set it when a proxy rewrites the
   * Host header, or to pin the value rather than trust a header.
   */
  PUBLIC_API_URL: z
    .string()
    .optional()
    .transform((v) => v?.replace(/\/+$/, '')),

  // TikTok Lead Generation — optional until the Business account is wired up.
  TIKTOK_APP_ID: z.string().optional(),
  TIKTOK_APP_SECRET: z.string().optional(),
  /**
   * Ours to invent, not TikTok's. TikTok never calls the webhook to verify it —
   * the subscription is created by an API call carrying the app secret. This
   * only guards the GET route an operator uses to confirm the URL is reachable.
   */
  TIKTOK_VERIFY_TOKEN: z.string().optional(),
  TIKTOK_ACCESS_TOKEN: z.string().optional(),
  /**
   * The ad account the Instant Forms live under. Needed because TikTok's lead
   * pull is scoped to an advertiser and a form: there is no fetch-by-lead-id.
   */
  TIKTOK_ADVERTISER_ID: z.string().optional(),
  TIKTOK_API_VERSION: z.string().default('v1.3'),

  // Snapchat Lead Generation — optional until the Ads account is wired up.
  SNAPCHAT_APP_SECRET: z.string().optional(),
  SNAPCHAT_VERIFY_TOKEN: z.string().optional(),
  SNAPCHAT_ACCESS_TOKEN: z.string().optional(),
  SNAPCHAT_API_VERSION: z.string().default('v1'),

  /**
   * The Firebase service account, as the whole JSON blob rather than a path.
   * Railway has no filesystem to keep a key file on, and a key committed
   * next to the code is a key published to the world.
   *
   * Push notifications are simply off when it is absent; nothing else is.
   */
  FIREBASE_SERVICE_ACCOUNT: z.string().optional(),

  // A lead arriving again within this window is treated as a duplicate.
  LEAD_DEDUPE_WINDOW_DAYS: z.coerce.number().int().nonnegative().default(30),
  // A "new" lead untouched for this long raises a stale alert.
  LEAD_STALE_HOURS: z.coerce.number().int().positive().default(4),

  ENABLE_CRON: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  console.error(`\nInvalid environment configuration:\n${issues}\n\nCopy .env.example to .env and fill it in.\n`);
  process.exit(1);
}

const raw = parsed.data;

/**
 * Parse a JSON map from the environment.
 *
 * A malformed value here must not take the server down — the rest of the CRM
 * works fine without it, and a hard exit on a mistyped brace would turn a
 * webhook misconfiguration into an outage. It is logged loudly and treated as
 * absent instead.
 */
function jsonMap(value, name) {
  if (!value) return {};
  try {
    const parsedValue = JSON.parse(value);
    if (!parsedValue || typeof parsedValue !== 'object' || Array.isArray(parsedValue)) {
      throw new Error('expected a JSON object');
    }
    return Object.fromEntries(
      Object.entries(parsedValue).map(([k, v]) => [String(k).trim(), String(v).trim()]),
    );
  } catch (err) {
    console.error(`${name} is not valid JSON and will be ignored: ${err.message}`);
    return {};
  }
}

/**
 * Parse a JSON array of strings from the environment, tolerating a plain
 * comma-separated list. Same reasoning as jsonMap: a typo here must not take
 * the server down, and the raw editors people paste into mangle quotes.
 */
function jsonList(value, name) {
  if (!value) return [];
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsedValue = JSON.parse(trimmed);
      if (!Array.isArray(parsedValue)) throw new Error('expected a JSON array');
      return parsedValue.map((v) => String(v).trim()).filter(Boolean);
    } catch (err) {
      console.error(`${name} is not valid JSON and will be ignored: ${err.message}`);
      return [];
    }
  }
  return trimmed.split(',').map((v) => v.trim()).filter(Boolean);
}

/** Every secret a Meta delivery may legitimately be signed with. */
function metaSecrets(raw) {
  const all = [raw.META_APP_SECRET, ...jsonList(raw.META_APP_SECRETS, 'META_APP_SECRETS')];
  return [...new Set(all.map((s) => (s ?? '').trim()).filter(Boolean))];
}

export const env = Object.freeze({
  ...raw,
  isProd: raw.NODE_ENV === 'production',
  isDev: raw.NODE_ENV === 'development',
  corsOrigins: raw.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
  metaAppSecrets: metaSecrets(raw),
  metaPageTokens: jsonMap(raw.META_PAGE_TOKENS, 'META_PAGE_TOKENS'),
  metaPageBranches: jsonMap(raw.META_PAGE_BRANCHES, 'META_PAGE_BRANCHES'),
  tiktokFormBranches: jsonMap(raw.TIKTOK_FORM_BRANCHES, 'TIKTOK_FORM_BRANCHES'),
  metaConfigured: Boolean(metaSecrets(raw).length > 0 && raw.META_VERIFY_TOKEN),
  // Sending stages back needs a dataset of its own and a token of its own;
  // the page tokens that read leads in cannot write events out.
  metaPageDatasets: jsonMap(raw.META_PAGE_DATASETS, 'META_PAGE_DATASETS'),
  metaDatasetTokens: jsonMap(raw.META_DATASET_TOKENS, 'META_DATASET_TOKENS'),
  // Configured when there is somewhere to send and something to send with:
  // either the single-account pair, or a per-page map that names datasets.
  metaCapiConfigured: Boolean(
    raw.META_CAPI_ENABLED &&
      ((raw.META_DATASET_ID && raw.META_CAPI_TOKEN) ||
        Object.keys(jsonMap(raw.META_PAGE_DATASETS, 'META_PAGE_DATASETS')).length > 0),
  ),
  // The app secret alone decides whether TikTok deliveries can be trusted;
  // the verify token guards a route TikTok never calls, so it is not required.
  tiktokConfigured: Boolean(raw.TIKTOK_APP_SECRET),
  snapchatConfigured: Boolean(raw.SNAPCHAT_APP_SECRET && raw.SNAPCHAT_VERIFY_TOKEN),
});

export default env;
