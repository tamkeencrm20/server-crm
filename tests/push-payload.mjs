/**
 * What actually leaves for Firebase.
 *
 * Every notification in this system carries its text in two languages. FCM's
 * notification.title is a string, and for a long time the object went out
 * untouched: malformed on arrival, answered with invalid-argument, and — in
 * the code of the day — taken as proof that the phone's token was dead. One
 * lead arriving was enough to unsubscribe a device for good.
 *
 * These checks stand between that and the sales team. They intercept the
 * message at the Firebase client rather than mocking our own function, so
 * they fail if anyone puts an object, or a relative link, back into it.
 *
 *   node tests/push-payload.mjs
 *
 * Needs a database (MONGO_URI) and nothing else — Firebase is never called.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';

process.env.CORS_ORIGINS = process.env.CORS_ORIGINS ?? 'https://www.tamkentrainingcrm.com';

const MONGO = process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm';

let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

// A syntactically valid service account, so the Admin SDK initialises. No
// request ever leaves: send is replaced below.
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  project_id: 'tamkeen-crm',
  private_key_id: 'test',
  private_key: privateKey,
  client_email: 'test@tamkeen-crm.iam.gserviceaccount.com',
  client_id: '1',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
});

const { getMessaging } = await import('firebase-admin/messaging');
const { pushToUsers, localize } = await import('../src/services/push.service.js');
const { notify } = await import('../src/services/notification.service.js');
const User = (await import('../src/models/User.js')).default;
const Device = (await import('../src/models/Device.js')).default;
const Notification = (await import('../src/models/Notification.js')).default;

await mongoose.connect(MONGO);

// Intercept at the client: whatever we hand Firebase is captured here.
const sent = [];
let messaging = null;
const originalGetMessaging = getMessaging;

async function withCapture(fn) {
  sent.length = 0;
  if (!messaging) {
    // Touch the service once so it initialises its own app, then patch that
    // app's messaging instance — the same object the service will reuse.
    await pushToUsers([], {});
    messaging = originalGetMessaging();
  }
  const real = messaging.sendEachForMulticast.bind(messaging);
  messaging.sendEachForMulticast = async (message) => {
    sent.push(message);
    return {
      successCount: message.tokens.length,
      failureCount: 0,
      responses: message.tokens.map(() => ({ success: true })),
    };
  };
  try {
    return await fn();
  } finally {
    messaging.sendEachForMulticast = real;
  }
}

const stamp = Date.now().toString().slice(-8);
const mk = async (locale) => {
  const user = await User.create({
    name: `Push probe ${locale} ${stamp}`,
    email: `push.${locale}.${stamp}@example.com`,
    role: 'agent',
    locale,
    passwordHash: 'x'.repeat(60),
  });
  await Device.create({ user: user._id, token: `tok-${locale}-${stamp}`, platform: 'web' });
  return user;
};

const arabicUser = await mk('ar');
const englishUser = await mk('en');

try {
  // ---- The shape every notification in this system has --------------------
  section('A bilingual notification');

  const bilingual = {
    title: { ar: 'عميل جديد تم إسناده إليك', en: 'A new lead was assigned to you' },
    body: { ar: 'محمد عبدالله — إدارة المشاريع', en: 'Mohammed Abdullah — Project Management' },
    link: '/leads/6b0cd199e4d8b239686f3be3',
    data: { type: 'lead_assigned', leadId: '6b0cd199e4d8b239686f3be3' },
  };

  await withCapture(() => pushToUsers([arabicUser._id, englishUser._id], bilingual));

  check('something was sent', sent.length > 0, `${sent.length} batches`);

  // Data-only: the text travels in `data`, so the Firebase worker has
  // nothing to display and ours is the only thing that draws.
  check('no notification block is sent, or the SDK draws a second one',
    sent.every((m) => m.notification === undefined), JSON.stringify(sent.map((m) => m.notification)));

  const titles = sent.map((m) => m.data?.title);
  const bodies = sent.map((m) => m.data?.body);

  check('the title reaches Firebase as a string, never an object',
    titles.every((t) => typeof t === 'string'),
    JSON.stringify(titles));
  check('so does the body',
    bodies.every((b) => typeof b === 'string'),
    JSON.stringify(bodies));
  check('and neither is the string "[object Object]"',
    [...titles, ...bodies].every((t) => !String(t).includes('[object')),
    JSON.stringify(titles));

  check('the Arabic reader gets the Arabic',
    titles.includes('عميل جديد تم إسناده إليك'), JSON.stringify(titles));
  check('the English reader gets the English',
    titles.includes('A new lead was assigned to you'), JSON.stringify(titles));
  check('two languages means two sends, not one mixed one',
    sent.length === 2, `${sent.length} batches`);
  check('each send carries only its own language’s devices',
    sent.every((m) => m.tokens.length === 1), JSON.stringify(sent.map((m) => m.tokens)));

  // ---- The link -----------------------------------------------------------
  section('The link a tap follows');

  const links = sent.map((m) => m.data?.link);
  check('travels with the message, for our own worker to open',
    links.every((l) => l === '/leads/6b0cd199e4d8b239686f3be3'), JSON.stringify(links));

  // ---- Delivery ----------------------------------------------------------
  section('How it is delivered');

  check('urgency is high, so a sleeping phone is woken rather than batched',
    sent.every((m) => m.webpush?.headers?.Urgency === 'high'),
    JSON.stringify(sent.map((m) => m.webpush?.headers)));
  check('it survives a night with the phone off',
    sent.every((m) => Number(m.webpush?.headers?.TTL) >= 3600),
    JSON.stringify(sent.map((m) => m.webpush?.headers?.TTL)));
  check('no webpush.notification, which FCM would turn into a second draw',
    sent.every((m) => m.webpush?.notification === undefined));
  check('no native-app platform config on a browser token',
    sent.every((m) => m.android === undefined && m.apns === undefined));

  check('every data value is a string, as FCM requires',
    sent.every((m) => Object.values(m.data).every((v) => typeof v === 'string')),
    JSON.stringify(sent.map((m) => m.data)));

  // ---- Through the real notification path ---------------------------------
  section('The path a real lead takes');

  await withCapture(async () => {
    await notify({
      user: arabicUser._id,
      type: 'lead_assigned',
      title: { ar: 'عميل جديد', en: 'New lead' },
      body: { ar: 'اختبار', en: 'Probe' },
      link: '/leads/abc',
    });
    // notify() pushes without awaiting, on purpose.
    await new Promise((r) => setTimeout(r, 400));
  });

  check('notify() sends a well-formed push',
    sent.length === 1 && typeof sent[0]?.data?.title === 'string',
    JSON.stringify(sent[0]?.data ?? null));
  check('with the recipient’s own language',
    sent[0]?.data?.title === 'عميل جديد', sent[0]?.data?.title);

  // ---- localize on its own ------------------------------------------------
  section('Choosing the language');

  check('an object resolves to the asked-for language', localize({ ar: 'ع', en: 'E' }, 'en') === 'E');
  check('and falls back to Arabic', localize({ en: 'only english' }, 'ar') === 'only english');
  check('a plain string passes through', localize('plain', 'ar') === 'plain');
  check('nothing ever returns an object',
    [localize({ ar: 'ع' }), localize('s'), localize(null), localize(42)].every((v) => typeof v === 'string'));

  // ---- A token is retired only when the token is the problem --------------
  section('When a device is struck off');

  const { default: Dev } = await import('../src/models/Device.js');
  const probe = await Dev.findOne({ token: `tok-ar-${stamp}` });

  const failWith = async (code) => {
    await Dev.updateOne({ _id: probe._id }, { $set: { failedAt: null, failureReason: null } });
    const real = messaging.sendEachForMulticast.bind(messaging);
    messaging.sendEachForMulticast = async (message) => ({
      successCount: 0,
      failureCount: message.tokens.length,
      responses: message.tokens.map(() => ({ success: false, error: { code } })),
    });
    try {
      await pushToUsers([arabicUser._id], { title: 'x', body: 'y' });
    } finally {
      messaging.sendEachForMulticast = real;
    }
    return Dev.findById(probe._id).lean();
  };

  check('an unregistered token is retired',
    Boolean((await failWith('messaging/registration-token-not-registered')).failedAt));
  check('a malformed message of ours does NOT retire the phone',
    !(await failWith('messaging/invalid-argument')).failedAt,
    'invalid-argument is our fault, not the device’s');
  check('a temporary outage does not retire it either',
    !(await failWith('messaging/server-unavailable')).failedAt);
} finally {
  await Promise.all([
    User.deleteMany({ email: { $regex: `${stamp}@example.com$` } }),
    Device.deleteMany({ token: { $regex: `-${stamp}$` } }),
    Notification.deleteMany({ user: { $in: [arabicUser._id, englishUser._id] } }),
  ]);
  await mongoose.disconnect();
}

console.log(`\n\x1b[1m${passed} passed, ${failures.length} failed\x1b[0m`);
if (failures.length > 0) {
  failures.forEach((f) => console.log(`  - ${f}`));
  process.exit(1);
}
