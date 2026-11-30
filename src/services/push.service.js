import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';

import env from '../config/env.js';
import logger from '../utils/logger.js';
import Device from '../models/Device.js';

/**
 * Push notifications, to the phones in people's pockets.
 *
 * The CRM already stores a notification and pushes it down a socket, which
 * reaches anyone with the app open. This is for everyone else: the agent
 * driving between branches, the one whose laptop is shut. It is the whole
 * reason a lead can be answered in minutes rather than whenever someone next
 * opens the site.
 *
 * Firebase is free at any volume this centre will reach, which is why there
 * is no WhatsApp integration here.
 */

/**
 * Read the credential, accepting either the raw JSON or a base64 copy of it.
 *
 * The raw form is one long line containing quotes and the literal escaped
 * newlines inside private_key, and deployment dashboards mangle exactly that
 * — the same editor already turned a quoted JSON map into something
 * unparseable once in this project. Base64 has none of those characters, so
 * it survives any text box, and `base64 -w0 key.json` is one command.
 *
 * Detection is by shape rather than a separate variable: valid JSON for this
 * file always starts with a brace, and base64 never does.
 */
function decodeCredential(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('{')) return trimmed;
  return Buffer.from(trimmed, 'base64').toString('utf8');
}

let messaging = null;
let initError = null;

/**
 * Start the Admin SDK, once.
 *
 * The credential arrives as a JSON blob in an environment variable rather
 * than a file on disk: Railway has no filesystem to put a key file on, and a
 * key committed to the repository is a key published to the world.
 */
function client() {
  if (messaging) return messaging;
  if (initError) return null;

  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    initError = new Error('FIREBASE_SERVICE_ACCOUNT is not set');
    logger.warn('Push notifications are disabled: FIREBASE_SERVICE_ACCOUNT is not set');
    return null;
  }

  try {
    const credentials = JSON.parse(decodeCredential(env.FIREBASE_SERVICE_ACCOUNT));
    const app = getApps().length > 0
      ? getApps()[0]
      : initializeApp({ credential: cert(credentials) });
    messaging = getMessaging(app);
    logger.info(`Push notifications ready (project ${credentials.project_id})`);
    return messaging;
  } catch (err) {
    initError = err;
    // A malformed credential must not take the API down. Every other feature
    // works without push, and an unparseable environment variable is a
    // configuration mistake to report, not a reason to refuse to boot.
    logger.error('Could not start Firebase messaging, push notifications are disabled', err);
    return null;
  }
}

export function pushConfigured() {
  return Boolean(env.FIREBASE_SERVICE_ACCOUNT) && !initError;
}

/**
 * Whether push is genuinely working, for the health endpoint.
 *
 * Deliberately starts the SDK rather than just checking that the variable
 * exists. A credential that is present but truncated, double-quoted by a
 * deployment dashboard, or simply the wrong file fails only at
 * initialisation — and until something tries, the server looks perfectly
 * healthy while notifying nobody.
 *
 * The project id is returned too. It is the public half of the credential
 * and identifies no secret, but it is the one value that distinguishes
 * "pointed at the right Firebase project" from "pointed at someone else's".
 */
export function pushStatus() {
  const ready = Boolean(client());
  let projectId = null;
  if (env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      projectId = JSON.parse(decodeCredential(env.FIREBASE_SERVICE_ACCOUNT)).project_id ?? null;
    } catch {
      projectId = null;
    }
  }
  return { ready, projectId };
}

/**
 * Register a device for a person, or move it to them.
 *
 * Upserted on the token rather than created: a browser keeps its token
 * across sign-ins, so a second sign-in on the same machine must update the
 * row, not add a twin that would deliver every notification twice.
 *
 * @returns {Promise<object>} the stored device
 */
export async function registerDevice(userId, { token, platform = 'web', userAgent } = {}) {
  return Device.findOneAndUpdate(
    { token },
    {
      $set: {
        user: userId,
        platform,
        userAgent,
        lastSeenAt: new Date(),
        // Re-registering is the browser telling us the token works again.
        failedAt: null,
        failureReason: null,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

export async function unregisterDevice(token) {
  await Device.deleteOne({ token });
}

/**
 * Send one notification to every live device of the given people.
 *
 * Never throws. A notification is already stored in the database and sent
 * over the socket by the time this runs; failing the business action because
 * a phone could not be reached would be the tail wagging the dog.
 *
 * @param {Array<string|object>} userIds
 * @param {object} payload
 * @param {string} payload.title
 * @param {string} payload.body
 * @param {string} [payload.link]   path to open when tapped, e.g. /leads/123
 * @param {object} [payload.data]   extra fields the page can read
 * @returns {Promise<{sent:number, failed:number, skipped:boolean}>}
 */
export async function pushToUsers(userIds, { title, body, link, data = {} } = {}) {
  const fcm = client();
  if (!fcm) return { sent: 0, failed: 0, skipped: true };

  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  if (ids.length === 0) return { sent: 0, failed: 0, skipped: false };

  const devices = await Device.find({ user: { $in: ids }, failedAt: null })
    .select('token')
    .lean();
  if (devices.length === 0) return { sent: 0, failed: 0, skipped: false };

  const tokens = devices.map((d) => d.token);

  // Data-only beneath the notification: the service worker reads these to
  // decide where a tap should land, and they survive when the browser draws
  // the notification itself.
  const message = {
    notification: { title, body },
    data: {
      ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? '')])),
      link: link ?? '/',
    },
    webpush: {
      notification: {
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-72.png',
        // Replaces an earlier notification about the same lead instead of
        // stacking five of them on the lock screen. Anything without a lead
        // — a test, a system message — is left untagged so it can never
        // silently replace something else.
        tag: data.leadId ? `lead:${data.leadId}` : undefined,
        // Shown even if an identical one is already on screen.
        renotify: Boolean(data.leadId),
        dir: 'rtl',
        lang: 'ar',
      },
      fcmOptions: { link: link ?? '/' },
    },
    android: { priority: 'high' },
    apns: { payload: { aps: { sound: 'default' } } },
  };

  try {
    const result = await fcm.sendEachForMulticast({ tokens, ...message });
    await retireDeadTokens(result.responses, tokens);
    return { sent: result.successCount, failed: result.failureCount, skipped: false };
  } catch (err) {
    logger.error('Push send failed', err);
    return { sent: 0, failed: tokens.length, skipped: false };
  }
}

/**
 * Mark tokens Firebase has told us are gone.
 *
 * Only for the two errors that mean the token will never work again — the
 * app was uninstalled, or the registration was replaced. Every other failure
 * is treated as temporary: a timeout or a quota error retires nothing, or a
 * bad afternoon at Google would silently unsubscribe the whole sales team.
 */
async function retireDeadTokens(responses, tokens) {
  const dead = [];
  responses.forEach((res, i) => {
    if (res.success) return;
    const code = res.error?.code ?? '';
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token' ||
      code === 'messaging/invalid-argument'
    ) {
      dead.push({ token: tokens[i], reason: code });
    }
  });

  if (dead.length === 0) return;

  await Promise.all(
    dead.map(({ token, reason }) =>
      Device.updateOne({ token }, { $set: { failedAt: new Date(), failureReason: reason } }),
    ),
  );
  logger.info(`Retired ${dead.length} dead push token(s)`);
}

/** How many people have a working device — the number the admin screen needs. */
export async function pushReachSummary(userIds) {
  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  const reachable = await Device.distinct('user', { user: { $in: ids }, failedAt: null });
  return { total: ids.length, reachable: reachable.length };
}
