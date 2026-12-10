/**
 * A handful of values that the operators set, not the deployers.
 *
 * Almost everything configurable here lives in environment variables, and
 * should: they are set once, they are the same for every run, and keeping them
 * out of the database keeps them out of backups. This collection is for the
 * exception — a credential the app obtains for itself at runtime.
 *
 * TikTok is the case that forced it. Its access token is not something anyone
 * can look up and paste: you open an authorization URL, TikTok redirects back
 * with a one-hour single-use `auth_code`, and the app trades that for a token.
 * Routing the result through a human means the token is read out, copied, put
 * in a chat or a screenshot, pasted into Railway, and the service restarted —
 * and that is exactly how this project's secrets leaked twice. The app does the
 * trade and keeps the result, and nobody ever sees the token.
 *
 * `value` is marked select:false so a stray `.find()` cannot sweep secrets into
 * a log or an API response; read it deliberately with `.select('+value')`.
 */
import mongoose from 'mongoose';

const settingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    value: { type: String, select: false },
  },
  { timestamps: true },
);

export const SETTING_KEYS = Object.freeze({
  TIKTOK_ACCESS_TOKEN: 'tiktok.accessToken',
  TIKTOK_ADVERTISER_ID: 'tiktok.advertiserId',
  // Every ad account the token reaches. A subscription covers one account,
  // so a centre running a campaign per branch needs one per account.
  TIKTOK_ADVERTISER_IDS: 'tiktok.advertiserIds',
  /** Comma-joined scope ids the token actually carries. Not a secret. */
  TIKTOK_SCOPE: 'tiktok.scope',
});

/**
 * @param {string} key
 * @returns {Promise<string|undefined>}
 */
export async function readSetting(key) {
  const row = await mongoose.model('Setting').findOne({ key }).select('+value').lean();
  return row?.value || undefined;
}

/**
 * @param {string} key
 * @param {string} value
 */
export async function writeSetting(key, value) {
  await mongoose
    .model('Setting')
    .updateOne({ key }, { $set: { value } }, { upsert: true });
}

export default mongoose.model('Setting', settingSchema);
