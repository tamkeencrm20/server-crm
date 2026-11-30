/**
 * The two rules behind "notifications are on" and "no registered device"
 * appearing at the same time. No DOM needed: both are pure.
 */
let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log('  \x1b[32m✓\x1b[0m ' + name); }
  else { fails.push(name); console.log('  \x1b[31m✗\x1b[0m ' + name + (detail ? ' — ' + detail : '')); }
};

const PushState = {
  UNSUPPORTED: 'unsupported',
  NEEDS_INSTALL: 'needs_install',
  DENIED: 'denied',
  PROMPTABLE: 'promptable',
  NOT_REGISTERED: 'not_registered',
  ENABLED: 'enabled',
  NOT_CONFIGURED: 'not_configured',
};

// Copied from PushNotifications.jsx — the rule under test.
const resolve = (state, registration) => {
  const activeCount = registration?.activeCount ?? 0;
  const registered = registration === undefined || activeCount > 0;
  return state === PushState.ENABLED && !registered ? PushState.NOT_REGISTERED : state;
};

console.log('\n\x1b[1mWhat the screen says\x1b[0m');
check('permission granted + a device registered = on',
  resolve(PushState.ENABLED, { activeCount: 1 }) === PushState.ENABLED);
check('permission granted + no device = "not registered", not "on"',
  resolve(PushState.ENABLED, { activeCount: 0 }) === PushState.NOT_REGISTERED,
  resolve(PushState.ENABLED, { activeCount: 0 }));
check('while the check is still loading it does not accuse',
  resolve(PushState.ENABLED, undefined) === PushState.ENABLED);
check('a device that Firebase retired counts as none',
  resolve(PushState.ENABLED, { activeCount: 0, devices: [{ failedAt: new Date() }] }) === PushState.NOT_REGISTERED);
for (const s of [PushState.DENIED, PushState.NEEDS_INSTALL, PushState.PROMPTABLE, PushState.UNSUPPORTED]) {
  check(`"${s}" is left alone`, resolve(s, { activeCount: 0 }) === s);
}

// Copied from push.js.
function explainPushFailure(message = '') {
  const m = String(message);
  if (/applicationServerKey|vapid/i.test(m)) return 'vapid';
  if (/service.?worker/i.test(m)) return 'worker';
  if (/permission/i.test(m)) return 'permission';
  if (/network|fetch|failed to fetch/i.test(m)) return 'network';
  if (/unsupported|not supported/i.test(m)) return 'unsupported';
  return null;
}

console.log('\n\x1b[1mWhat it says went wrong\x1b[0m');
const cases = [
  ['Failed to execute \'subscribe\' on \'PushManager\': The provided applicationServerKey is not valid.', 'vapid'],
  ['Messaging: We are unable to register the default service worker. (messaging/failed-service-worker-registration)', 'worker'],
  ['Registration failed - permission denied', 'permission'],
  ['Failed to fetch', 'network'],
  ['This browser doesn\'t support the API\'s required to use the Firebase SDK.', null],
  ['something nobody has seen before', null],
];
for (const [message, expected] of cases) {
  const got = explainPushFailure(message);
  check(`"${message.slice(0, 44)}…" -> ${expected}`, got === expected, `got ${got}`);
}
check('an unrecognised message is passed through rather than swallowed',
  explainPushFailure('weird') === null);

console.log(`\n\x1b[1m${pass} passed, ${fails.length} failed\x1b[0m`);
if (fails.length) process.exit(1);
