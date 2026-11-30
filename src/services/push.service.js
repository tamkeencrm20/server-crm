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

  // The devices, each with the language its owner reads. Everything in this
  // system carries its text in both, and Firebase takes one string — so the
  // choice has to be made here, per recipient, and it needs the owner.
  const devices = await Device.find({ user: { $in: ids }, failedAt: null })
    .select('token user')
    .populate('user', 'locale')
    .lean();
  if (devices.length === 0) return { sent: 0, failed: 0, skipped: false };

  // One send per language rather than per person: a branch is rarely more
  // than two groups, and Arabic text must not reach a colleague reading
  // English simply because they share a notification.
  const byLocale = new Map();
  for (const device of devices) {
    const locale = device.user?.locale === 'en' ? 'en' : 'ar';
    if (!byLocale.has(locale)) byLocale.set(locale, []);
    byLocale.get(locale).push(device.token);
  }

  let sent = 0;
  let failed = 0;

  for (const [locale, localeTokens] of byLocale) {
    // eslint-disable-next-line no-await-in-loop
    const result = await sendBatch(fcm, localeTokens, {
      title: localize(title, locale),
      body: localize(body, locale),
      link,
      data,
    });
    sent += result.sent;
    failed += result.failed;
  }

  return { sent, failed, skipped: false };
}

/**
 * One language's worth of tokens.
 *
 * @returns {Promise<{sent:number, failed:number}>}
 */
async function sendBatch(fcm, tokens, { title, body, link, data }) {

  /**
   * Data-only, deliberately.
   *
   * A `notification` block here would be drawn by the Firebase service
   * worker *and* passed to our own handler, which draws it again — two
   * notifications for one lead, saved today only by both happening to carry
   * the same tag. With the text in `data`, the SDK has nothing to display
   * and our worker is the only thing that draws, with our icon, our
   * right-to-left direction and our link.
   *
   * Everything in `data` must be a string: FCM rejects anything else, and
   * the values arrive at the worker as strings regardless.
   */
  const message = {
    data: {
      ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? '')])),
      title: String(title ?? ''),
      body: String(body ?? ''),
      link: link ?? '/',
    },
    webpush: {
      /*
       * Headers only. A `notification` here would be merged by FCM into a
       * displayable notification, which is precisely what we are avoiding:
       * the Firebase worker would draw it and then hand it to our handler to
       * draw again. Our service worker sets the icon, the direction and the
       * tag itself.
       *
       * Urgency high so a sleeping phone is woken rather than having this
       * batched with whatever else is queued for it; a day's TTL so a phone
       * that was off overnight still gets the lead in the morning, by which
       * time anything older is the follow-up list's problem, not a push's.
       */
      headers: { Urgency: 'high', TTL: '86400' },
    },
    /*
     * No android or apns block. Both configure delivery to tokens issued by
     * a native app, and every registration here is a browser — the one place
     * urgency matters for us is the webpush header above. An apns payload
     * carrying a sound but no alert is also exactly the kind of thing FCM
     * answers with invalid-argument, and this system has paid for that once.
     * They belong here the day a native app registers, written for it.
     */
  };

  try {
    const result = await fcm.sendEachForMulticast({ tokens, ...message });
    await retireDeadTokens(result.responses, tokens);

    // Say what went wrong, with the code. A silent failureCount is how a
    // malformed message went unnoticed for days while everyone assumed the
    // phones were at fault.
    if (result.failureCount > 0) {
      const reasons = [
        ...new Set(result.responses.filter((r) => !r.success).map((r) => r.error?.code ?? 'unknown')),
      ];
      logger.error(
        `Push: ${result.failureCount}/${tokens.length} failed — ${reasons.join(', ')}`,
      );
    }

    return { sent: result.successCount, failed: result.failureCount };
  } catch (err) {
    logger.error('Push send failed', err);
    return { sent: 0, failed: tokens.length };
  }
}

export function localize(value, locale = 'ar') {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const picked = value[locale] ?? value.ar ?? value.en;
    if (typeof picked === 'string') return picked;
  }
  logger.error(`Push: notification text is not a string (${typeof value}), sending empty`);
  return '';
}

/**
 * Mark tokens Firebase has told us are gone.
 *
 * Only the two errors that mean the token will never work again — the app
 * was uninstalled, or the registration was replaced. Every other failure is
 * treated as temporary: a timeout or a quota error retires nothing, or a bad
 * afternoon at Google would silently unsubscribe the whole sales team.
 *
 * invalid-argument used to be on this list and must never go back on it. It
 * is what Firebase answers when *our* message is malformed, and retiring the
 * token for it meant one bad payload permanently unsubscribed every phone it
 * was sent to — the registration looked fine to its owner, and nothing was
 * ever delivered to it again.
 */
async function retireDeadTokens(responses, tokens) {
  const dead = [];
  responses.forEach((res, i) => {
    if (res.success) return;
    const code = res.error?.code ?? '';
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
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

/**
 * Put back the devices our own bad message struck off.
 *
 * invalid-argument was once treated as "this token is dead", so a malformed
 * notification permanently unsubscribed every phone it was sent to. Those
 * registrations are perfectly good — nothing about the device changed — and
 * their owners have no way of knowing they were dropped, because the
 * notification screen on their phone still says notifications are allowed.
 *
 * Runs at boot. Idempotent: once there are no such rows it does nothing, and
 * it will never touch a token Firebase actually rejected as unregistered.
 */
export async function revivePushTokensRetiredByBug() {
  try {
    const result = await Device.updateMany(
      { failedAt: { $ne: null }, failureReason: 'messaging/invalid-argument' },
      { $set: { failedAt: null, failureReason: null } },
    );
    if (result.modifiedCount > 0) {
      logger.info(`Push: restored ${result.modifiedCount} device(s) retired by a malformed message`);
    }
    return result.modifiedCount;
  } catch (err) {
    logger.error('Push: could not restore retired devices', err);
    return 0;
  }
}

/** How many people have a working device — the number the admin screen needs. */
export async function pushReachSummary(userIds) {
  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  const reachable = await Device.distinct('user', { user: { $in: ids }, failedAt: null });
  return { total: ids.length, reachable: reachable.length };
}
