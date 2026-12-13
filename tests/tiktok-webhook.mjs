/**
 * TikTok Lead Generation, against the payload TikTok actually sends.
 *
 * The integration was written to a guess: a `data` array of objects carrying
 * `lead_id` and `field_data`, signed into `x-tt-signature`. The published
 * specification is none of those. TikTok sends a Meta-shaped envelope —
 * `{ object: 1, entry: [...], time }` — with the answers inline under
 * `entry[].changes` as `{ field, value }` pairs, and signs it with HMAC-SHA256
 * into `X-Open-Signature`. Every one of those differences silently drops the
 * lead rather than failing loudly, which is the worst way for an intake to be
 * wrong: the ad spends, the form submits, and nothing arrives.
 *
 *   node tests/tiktok-webhook.mjs
 *
 * Reads nothing and writes nothing. Mongo is connected only because resolving a
 * branch name goes through the Branch model; no document is created.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';

const MONGO = process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm';
const SECRET = 'test-app-secret-not-a-real-one';

// Set before anything imports env.js: that module freezes a snapshot of
// process.env at import time, so assigning later has no effect.
process.env.TIKTOK_APP_SECRET = SECRET;
process.env.TIKTOK_ADVERTISER_ID = '7000000000000000000';
process.env.TIKTOK_APP_ID = 'app-1';
process.env.TIKTOK_ACCESS_TOKEN = 'token-1';

let passed = 0; const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
};

await mongoose.connect(MONGO);
await import('../src/models/Branch.js');

const { verifySignature, mapLeadToDraft, parseBody, leadForms, createTestLead } = await import(
  '../src/services/tiktok.service.js',
);
const { extractTikTokDeliveries } = await import('../src/modules/platforms/index.js');

// ---------------------------------------------------------------------------
// The payload, copied from TikTok's "Subscribe to leads" sample with Tamkeen's
// own questions in place of the generic ones.
// ---------------------------------------------------------------------------

const payload = {
  object: 1,
  entry: [
    {
      id: '7510000000000000001',
      page_id: '1790000000000000001',
      page_name: 'استفسار الدورات - دبي',
      campaign_id: 1800000000000000001,
      campaign_name: 'Tamkeen - Lead Gen - Dec',
      adgroup_id: 1810000000000000001,
      adgroup_name: 'UAE 25-45',
      ad_id: 1820000000000000001,
      ad_name: 'Reel A',
      create_time: 1765000000,
      changes: [
        { field: 'name', value: 'سارة المنصوري' },
        { field: 'phone_number', value: '٠٥٥١٢٣٤٥٦٧' },
        { field: 'email', value: 'sara@example.com' },
        { field: 'الدورة', value: 'إدارة المشاريع' },
        { field: 'الفرع', value: 'دبي' },
      ],
      advertiser_id: '7000000000000000000',
      advertiser_name: 'Tamkeen Training Center',
      library_id: 0,
      lead_source: 'INSTANT_FORM',
    },
  ],
  time: 1765000060,
};

console.log('\nSignature — X-Open-Signature, HMAC-SHA256 over the payload');

const rawAscii = Buffer.from(JSON.stringify(payload)); // Arabic escaped by JSON? no — literal
const escapedBody = JSON.stringify(payload).replace(/[\u0080-￿]/g, (c) =>
  `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const hmac = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('hex');

check('accepts a digest over the raw bytes', verifySignature(rawAscii, hmac(rawAscii)));
check(
  'accepts a digest over the unicode-escaped payload, as TikTok documents',
  verifySignature(rawAscii, hmac(escapedBody)),
  'Arabic answers make raw and escaped differ, and TikTok signs the escaped form',
);
check('accepts a sha256= prefixed digest', verifySignature(rawAscii, `sha256=${hmac(rawAscii)}`));
check('rejects a wrong digest', verifySignature(rawAscii, hmac('something else')) === false);
check('rejects a missing header', verifySignature(rawAscii, undefined) === false);
check(
  'rejects a digest made with another secret',
  verifySignature(rawAscii, crypto.createHmac('sha256', 'wrong').update(rawAscii).digest('hex')) === false,
);

console.log('\nLong ids survive the parse');

// What TikTok puts on the wire: ids as bare numbers, nineteen digits long.
const onTheWire = `{"object":1,"time":1765000060,"entry":[{"id":7510000000000000001,
  "page_id":1790000000000000001,"advertiser_id":7000000000000000000,
  "create_time":1765000000,
  "changes":[{"field":"phone_number","value":"0551234567"},
             {"field":"name","value":"Sara"}]}]}`;

const mangled = JSON.parse(onTheWire);
check(
  'express.json alone would corrupt the lead id (the bug being guarded)',
  String(mangled.entry[0].id) === '7510000000000000000',
  String(mangled.entry[0].id),
);

const reparsed = parseBody(Buffer.from(onTheWire), mangled);
check('parseBody keeps the lead id exact', reparsed.entry[0].id === '7510000000000000001', String(reparsed.entry[0].id));
check('parseBody keeps the page id exact', reparsed.entry[0].page_id === '1790000000000000001');
check('parseBody leaves short numbers as numbers', reparsed.entry[0].create_time === 1765000000);
check('parseBody leaves object alone', reparsed.object === 1);
check(
  'parseBody does not touch digits inside a string',
  reparsed.entry[0].changes[0].value === '0551234567',
  reparsed.entry[0].changes[0].value,
);
check(
  'two leads one digit apart stay distinct',
  parseBody(Buffer.from('{"a":7510000000000000001,"b":7510000000000000002}'), {}).a !==
    parseBody(Buffer.from('{"a":7510000000000000001,"b":7510000000000000002}'), {}).b,
);
check('parseBody falls back when the body is not JSON', parseBody(Buffer.from('not json'), { ok: 1 }).ok === 1);

console.log('\nEnvelope — entry[], not data[]');

const deliveries = extractTikTokDeliveries(payload);
check('finds exactly one delivery', deliveries.length === 1, `got ${deliveries.length}`);
check('reads the lead id from entry[].id', deliveries[0]?.leadId === '7510000000000000001', deliveries[0]?.leadId);
check('carries the page id for the fallback pull', String(deliveries[0]?.envelope?.pageId) === '1790000000000000001');
check('carries the advertiser id', String(deliveries[0]?.envelope?.advertiserId) === '7000000000000000000');
check('drops a non-lead object', extractTikTokDeliveries({ object: 11, entry: [{ id: '1' }] }).length === 0);
check('survives an empty batch', extractTikTokDeliveries({ object: 1, entry: [] }).length === 0);
check(
  'handles a batch of several leads',
  extractTikTokDeliveries({ object: 1, entry: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }).length === 3,
);

console.log('\nMapping — changes[] into a Tamkeen lead');

const draft = await mapLeadToDraft(deliveries[0].inlineLead, deliveries[0].envelope);

check('reads the name', draft.fullName === 'سارة المنصوري', draft.fullName);
check('reads the phone and westernises the digits', draft.phone === '0551234567', draft.phone);
check('reads the email', draft.email === 'sara@example.com', draft.email);
check('reads the course', draft.courseRaw === 'إدارة المشاريع', draft.courseRaw);
check('reads the branch question', draft.branchRaw === 'دبي', draft.branchRaw);
check('tags the source as tiktok', draft.source === 'tiktok', draft.source);
check(
  'namespaces the lead id so it cannot collide with a Meta one',
  draft.meta.leadgenId === 'tiktok:7510000000000000001',
  draft.meta.leadgenId,
);
check('keeps the campaign name for reporting', draft.meta.campaignName === 'Tamkeen - Lead Gen - Dec');
check('keeps the form name', draft.meta.formName === 'استفسار الدورات - دبي');
check(
  'reads create_time as epoch seconds',
  draft.meta.createdTime.getTime() === 1765000000 * 1000,
  draft.meta.createdTime.toISOString(),
);
check(
  'keeps the raw answers for the agent to read',
  draft.meta.rawFields?.['phone number'] === '٠٥٥١٢٣٤٥٦٧',
  JSON.stringify(draft.meta.rawFields),
);

console.log('\nMapping — the Business API shape still works');

const testDelivery = extractTikTokDeliveries({
  object: 1,
  entry: [
    {
      id: '7510000000000000009',
      page_id: '1790000000000000001',
      create_time: 1765000000,
      // Exactly what /page/lead/mock/create/ returns: plausible name and
      // number, placeholders everywhere else, and no angle brackets.
      campaign_name: 'test lead: dummy data for campaign name',
      adgroup_name: 'test lead: dummy data for ad group name',
      ad_name: 'test lead: dummy data for ad name',
      changes: [
        { field: 'name', value: 'Jane Doe' },
        { field: 'phone_number', value: '8001000000' },
        { field: 'Availability', value: 'test lead: dummy data for Availability' },
      ],
    },
  ],
});
const testDraft = await mapLeadToDraft(testDelivery[0].inlineLead, testDelivery[0].envelope);
check("TikTok's test lead is flagged as a test", testDraft.isTest === true, String(testDraft.isTest));
// TikTok's placeholder name is plausible ("Jane Doe"), so it is kept as sent
// and the isTest flag is the only thing keeping the lead off a call list.
check('keeps the name TikTok sent', testDraft.fullName === 'Jane Doe', testDraft.fullName);

// The harder case: a form asking only for a name and a number, so no answer
// gives it away and only the campaign name does.
const bareTest = await mapLeadToDraft(
  {
    id: '7510000000000000010',
    campaign_name: 'test lead: dummy data for campaign name',
    changes: [
      { field: 'name', value: 'Jane Doe' },
      { field: 'phone_number', value: '8001000000' },
    ],
  },
  {},
);
check('a test lead with no placeholder answers is still caught', bareTest.isTest === true);

check('a real delivery is not flagged', draft.isTest !== true, String(draft.isTest));
check(
  "a real campaign whose name merely contains 'test' is not flagged",
  (await mapLeadToDraft({ id: '1', campaign_name: 'A/B test - Dubai', changes: [
    { field: 'name', value: 'Ali' }, { field: 'phone_number', value: '0551234567' },
  ] }, {})).isTest !== true,
);

const fromApi = await mapLeadToDraft(
  {
    id: '7510000000000000002',
    page_id: '1790000000000000001',
    create_time: '2026-12-06 09:30:00',
    lead_data: { name: 'Omar', phone_number: '0509876543' },
  },
  {},
);
check('reads lead_data', fromApi.fullName === 'Omar' && fromApi.phone === '0509876543');
check(
  'reads the string timestamp as UTC, not as Dubai local time',
  fromApi.meta.createdTime.toISOString() === '2026-12-06T09:30:00.000Z',
  fromApi.meta.createdTime.toISOString(),
);

console.log('\nSubscription — the server registers its own webhook');

const { subscribe, getSubscriptions } = await import('../src/services/tiktok.service.js');

// Stored settings outrank the environment, so a run that crashed partway
// through would otherwise leave a token behind and quietly change what the
// earlier checks are testing. Start from nothing.
{
  const mongoose = (await import('mongoose')).default;
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm');
  }
  const { default: Setting, SETTING_KEYS } = await import('../src/models/Setting.js');
  await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
}

// Stand in for the network so nothing leaves the machine.
const realFetch = globalThis.fetch;
let sent = null;
globalThis.fetch = async (url, init) => {
  sent = { url: String(url), init };
  return { ok: true, text: async () => JSON.stringify({ code: 0, data: { subscription_id: 'sub-1' } }) };
};

const CALLBACK = 'https://server-crm.example.app/api/tiktok/webhook';
const ok = await subscribe(CALLBACK);

check('reports success', ok.ok === true && ok.subscriptionId === 'sub-1', JSON.stringify(ok));
check('posts to /subscription/subscribe/', sent.url.endsWith('/v1.3/subscription/subscribe/'), sent.url);
check('uses POST', sent.init.method === 'POST');

const body = JSON.parse(sent.init.body);
check('asks for LEAD events', body.subscribe_entity === 'LEAD', body.subscribe_entity);
check('sends our callback url', body.callback_url === CALLBACK, body.callback_url);
check('sends the app id and secret at the top level', body.app_id === 'app-1' && body.secret === SECRET);
check(
  'sends the access token and advertiser inside subscription_detail',
  body.subscription_detail.access_token === 'token-1' &&
    body.subscription_detail.advertiser_id === '7000000000000000000',
  JSON.stringify(body.subscription_detail),
);

sent = null;
const insecure = await subscribe('http://server-crm.example.app/api/tiktok/webhook');
check('refuses a plain-http callback', insecure.ok === false, JSON.stringify(insecure));
check('and does not call TikTok to find that out', sent === null);

globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ code: 40002, message: 'Invalid advertiser_id' }) });
const refused = await subscribe(CALLBACK);
check("surfaces TikTok's own refusal message", refused.ok === false && refused.message === 'Invalid advertiser_id', JSON.stringify(refused));

globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ code: 0, data: { list: [{ callback_url: CALLBACK }] } }) });
const subs = await getSubscriptions();
check('reads back the registered subscriptions', subs.ok === true && subs.subscriptions.length === 1);

globalThis.fetch = realFetch;

console.log('\nAuthorize — the auth_code is traded for a token the app keeps');

const { authorize, accessToken, advertiserId, advertiserIds, integrationStatus } = await import(
  '../src/services/tiktok.service.js',
);
const { default: Setting, SETTING_KEYS } = await import('../src/models/Setting.js');

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });

globalThis.fetch = async (url, init) => {
  sent = { url: String(url), init };
  return {
    ok: true,
    text: async () => JSON.stringify({
      code: 0,
      access_token: 'long-term-token',
      token_type: 'Bearer',
      advertiser_ids: ['7294007054025697382'],
    }),
  };
};

const auth = await authorize('  one-hour-code  ');
check('reports success', auth.ok === true, JSON.stringify(auth));
check('posts to /oauth/token/', sent.url.endsWith('/v1.3/oauth/token/'), sent.url);

const authBody = JSON.parse(sent.init.body);
check('uses grant_type authorization_code', authBody.grant_type === 'authorization_code');
check('sends the app id as client_id', authBody.client_id === 'app-1');
check('sends the secret as client_secret', authBody.client_secret === SECRET);
check('trims the pasted code', authBody.code === 'one-hour-code', authBody.code);

check('stores the token', (await accessToken()) === 'long-term-token');
check('learns the ad account from the token', (await advertiserId()) === '7294007054025697382');
check('does not hand the token back to the caller', !JSON.stringify(auth).includes('long-term-token'));
check('reports the ad account back', auth.advertiserIds[0] === '7294007054025697382');
check('the stored token wins over the env var', (await accessToken()) !== 'token-1');

const st = await integrationStatus();
check('status reports authorized', st.authorized === true && st.accessTokenConfigured === true);

globalThis.fetch = async () => ({
  ok: true,
  text: async () => JSON.stringify({ code: 40001, message: 'Auth code is invalid or expired' }),
});
const stale = await authorize('used-already');
check(
  'an expired code surfaces TikTok' + "’" + 's wording',
  stale.ok === false && stale.message === 'Auth code is invalid or expired',
  JSON.stringify(stale),
);
check('and does not wipe the token already stored', (await accessToken()) === 'long-term-token');
check('an empty code never reaches TikTok', (await authorize('   ')).ok === false);

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = realFetch;

console.log('\nLead Management — the permission TikTok will not name');

const { hasLeadPermission, LEAD_MANAGEMENT_SCOPE } = await import('../src/services/tiktok.service.js');

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
check('unknown before any authorization', (await hasLeadPermission()) === null);

// A token issued with everything except leads — exactly the case that
// produced a bare "No permission" with nothing to act on.
globalThis.fetch = async () => ({
  ok: true,
  text: async () => JSON.stringify({
    code: 0,
    access_token: 'token-without-leads',
    advertiser_ids: ['7294007054025697382'],
    scope: [1, 2, 3, 4, 5, 6, 7, 8, 9],
  }),
});
const partial = await authorize('code-a');
check('the exchange still succeeds', partial.ok === true);
check('but reports the permission is absent', partial.canReadLeads === false);
check('and hasLeadPermission agrees', (await hasLeadPermission()) === false);

// The call still goes out: TikTok's permission table does not list
// /subscription/subscribe/ under any scope, so refusing locally on the
// missing scope would block a setup that may well work.
let subscribeAttempted = false;
globalThis.fetch = async () => {
  subscribeAttempted = true;
  return { ok: true, text: async () => JSON.stringify({ code: 0, data: { subscription_id: 'sub-2' } }) };
};
const allowed = await subscribe('https://server-crm.example.app/api/tiktok/webhook');
check('subscribing is still attempted without the scope', subscribeAttempted === true);
check('and succeeds if TikTok allows it', allowed.ok === true, JSON.stringify(allowed));

// But when TikTok does refuse, the missing scope is offered as the lead.
globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ code: 40100, message: 'No permission' }) });
const refused2 = await subscribe('https://server-crm.example.app/api/tiktok/webhook');
check('a refusal keeps TikTok’s own wording', /No permission/.test(refused2.message), refused2.message);
check('and flags the missing scope as the first thing to check', refused2.needsLeadPermission === true);
check(
  'naming the permission and the re-authorization',
  /Lead Management/.test(refused2.message) && /authorize again/.test(refused2.message),
  refused2.message,
);

globalThis.fetch = async () => ({
  ok: true,
  text: async () => JSON.stringify({
    code: 0,
    access_token: 'token-with-leads',
    advertiser_ids: ['7294007054025697382'],
    scope: [1, 2, LEAD_MANAGEMENT_SCOPE],
  }),
});
const full = await authorize('code-b');
check('re-authorizing with the scope flips it', full.canReadLeads === true);
check('and hasLeadPermission agrees', (await hasLeadPermission()) === true);
check('the new token replaced the old one', (await accessToken()) === 'token-with-leads');

const st2 = await integrationStatus();
check('status carries the permission for the page', st2.leadPermission === true);

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = realFetch;

console.log('\nAd account ids survive the oauth reply');

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });

// Exactly what TikTok sends: nineteen-digit ids as bare JSON numbers. Read
// with res.json() these lose their last three digits, and the account that
// gets stored does not exist — which TikTok then answers "No permission".
const REAL_ID = '7294007054025697382';
globalThis.fetch = async () => ({
  ok: true,
  text: async () =>
    `{"code":0,"message":"OK","access_token":"tok",` +
    `"advertiser_ids":[${REAL_ID},7299488105994650123],"scope":[1,2,12000000]}`,
});

check(
  'the id is past the point JSON numbers stay exact',
  Number(REAL_ID) > Number.MAX_SAFE_INTEGER,
);
check(
  'res.json() would have corrupted it (the bug being guarded)',
  String(JSON.parse(`{"a":${REAL_ID}}`).a) === '7294007054025697000',
);

const exact = await authorize('code-c');
check('the first ad account comes back whole', exact.advertiserIds[0] === REAL_ID, exact.advertiserIds[0]);
check('and so does the second', exact.advertiserIds[1] === '7299488105994650123', exact.advertiserIds[1]);
check('none of them end in the tell-tale 000', exact.advertiserIds.every((i) => !i.endsWith('000')));
check('the stored ad account is the real one', (await advertiserId()) === REAL_ID);
check('scopes still read correctly alongside', (await hasLeadPermission()) === true);

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = realFetch;

console.log('\nTest leads — the end-to-end check TikTok provides');

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = async () => ({
  ok: true,
  text: async () =>
    '{"code":0,"access_token":"tok","advertiser_ids":[7294007054025697382],"scope":[12000000]}',
});
await authorize('code-forms');

// Listing the forms.
let askedUrl = '';
globalThis.fetch = async (url, init) => {
  askedUrl = String(url);
  check('the forms list is a GET', !init || !init.method || init.method === 'GET');
  return {
    ok: true,
    text: async () =>
      '{"code":0,"data":{"list":[' +
      '{"page_id":7311119999922223333,"title":"استشارة مجانية","status":"PUBLISHED"},' +
      '{"page_id":7311119999922224444,"title":"مسودة","status":"EDITED"}]}}',
  };
};
const listed = await leadForms();
check('the forms come back', listed.ok === true && listed.forms.length === 2);
check('asked for lead-gen pages', askedUrl.includes('business_type=LEAD_GEN'), askedUrl);
check('scoped to the ad account', askedUrl.includes('advertiser_id=7294007054025697382'), askedUrl);
check(
  'the form id keeps all nineteen digits',
  listed.forms[0].pageId === '7311119999922223333',
  listed.forms[0].pageId,
);
check('a published form is marked published', listed.forms[0].published === true);
check('a draft is marked, not hidden', listed.forms[1].published === false);

// Creating one, on a form that already holds a test lead.
const calls = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  calls.push(u.split('/open_api/v1.3')[1] ?? u);
  if (u.includes('mock/get')) {
    return { ok: true, text: async () => '{"code":0,"data":{"lead_data":{"lead_id":7400000000000001111}}}' };
  }
  if (u.includes('mock/delete')) {
    const sent = JSON.parse(init.body);
    check(
      'the stale test lead is deleted by its full id',
      sent.lead_id === '7400000000000001111',
      sent.lead_id,
    );
    return { ok: true, text: async () => '{"code":0}' };
  }
  const sent = JSON.parse(init.body);
  check('created against the chosen form', sent.page_id === '7311119999922223333');
  check('and the right ad account', sent.advertiser_id === '7294007054025697382');
  check('as an instant-form lead', sent.lead_source === 'INSTANT_FORM');
  return { ok: true, text: async () => '{"code":0,"data":{"lead_data":{"lead_id":7400000000000009999}}}' };
};
const made = await createTestLead('7311119999922223333');
check('the test lead is created', made.ok === true, JSON.stringify(made));
check('its id survives whole', made.leadId === '7400000000000009999', made.leadId);
check('and it reports replacing the old one', made.replaced === true);
check(
  'the stale one was cleared before creating — a form holds only one',
  calls.indexOf('/page/lead/mock/delete/') < calls.indexOf('/page/lead/mock/create/'),
  calls.join(' then '),
);

// A refusal is passed on rather than swallowed.
globalThis.fetch = async (url) =>
  String(url).includes('mock/get')
    ? { ok: true, text: async () => '{"code":0,"data":{}}' }
    : { ok: true, text: async () => '{"code":40002,"message":""}' };
const denied = await createTestLead('7311119999922223333');
check('a refusal is reported, not swallowed', denied.ok === false);
check('and carries the code when the message is blank', /40002/.test(denied.message), denied.message);

check('a form must be chosen', (await createTestLead('')).ok === false);

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = realFetch;

console.log('\nEvery ad account gets its own subscription');

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = async () => ({
  ok: true,
  text: async () =>
    '{"code":0,"access_token":"tok","advertiser_ids":' +
    '[7294007054025697382,7299488105994650123,7477973176601952456,7542868479486788789],' +
    '"scope":[12000000]}',
});
const four = await authorize('code-four');
check('all four ad accounts come back', four.advertiserIds.length === 4);
check('and all four are stored', (await advertiserIds()).length === 4);

const subscribedFor = [];
globalThis.fetch = async (url, init) => {
  subscribedFor.push(JSON.parse(init.body).subscription_detail.advertiser_id);
  return { ok: true, text: async () => '{"code":0,"data":{"subscription_id":"sub-x"}}' };
};
const all = await subscribe('https://server-crm.example.app/api/tiktok/webhook');
check('one subscription per account, not just the first', subscribedFor.length === 4, String(subscribedFor.length));
check('covering every account', subscribedFor.includes('7542868479486788789'), subscribedFor.join(','));
check('ids are not truncated on the way out', subscribedFor.every((i) => !i.endsWith('000')));
check('and it reports the count', all.subscribedCount === 4 && all.totalCount === 4);

// One account refusing must not hide three that now work.
let nth = 0;
globalThis.fetch = async () => {
  nth += 1;
  return nth === 2
    ? { ok: true, text: async () => '{"code":40002,"message":"No permission"}' }
    : { ok: true, text: async () => '{"code":0,"data":{"subscription_id":"sub-y"}}' };
};
const partialSub = await subscribe('https://server-crm.example.app/api/tiktok/webhook');
check('a partial result still counts as success', partialSub.ok === true);
check('three of four subscribed', partialSub.subscribedCount === 3, String(partial.subscribedCount));
check('and the one that refused is named', partialSub.failures.length === 1, JSON.stringify(partialSub.failures));

globalThis.fetch = async () => ({ ok: true, text: async () => '{"code":40002,"message":"No permission"}' });
const none = await subscribe('https://server-crm.example.app/api/tiktok/webhook');
check('all refusing is a failure', none.ok === false);

await Setting.deleteMany({ key: { $in: Object.values(SETTING_KEYS) } });
globalThis.fetch = realFetch;

console.log('\nA form per branch routes the lead');

const Branch = (await import('../src/models/Branch.js')).default;

// Matched against whatever branches this database actually holds, by city
// rather than by a fixture's id: the point is that a lead lands in the right
// emirate, not that it lands on a document this test made.
const named = (doc) => [doc?.name?.ar, doc?.name?.en, doc?.city?.ar, doc?.city?.en].join(' ');
const landedIn = async (draft) => named(await Branch.findById(draft.branch).lean());

const haveAjman = await Branch.findOne({ isActive: true, $or: [{ 'city.en': /ajman/i }, { 'name.ar': /عجمان/ }] }).lean();
const haveDubai = await Branch.findOne({ isActive: true, $or: [{ 'city.en': /dubai/i }, { 'name.ar': /دبي/ }] }).lean();

if (!haveAjman || !haveDubai) {
  console.log('  (skipped — this database has no Ajman/Dubai branches to route to)');
} else {
  const byName = await mapLeadToDraft({
    lead_id: '7400000000000001234',
    page_id: '7311119999922223333',
    page_name: 'تسجيل اهتمام — فرع عجمان',
    changes: [{ field: 'name', value: 'سارة' }, { field: 'phone_number', value: '0501234567' }],
  });
  check('a form named for a branch routes there', /عجمان|Ajman/i.test(await landedIn(byName)));
  check('and records which rule decided', byName.meta.branchVia === 'form name', byName.meta.branchVia);

  const dubaiLead = await mapLeadToDraft({
    lead_id: '7400000000000001235',
    page_id: '7311119999922224444',
    page_name: 'Dubai branch — enquiry',
    changes: [{ field: 'name', value: 'Omar' }, { field: 'phone_number', value: '0507654321' }],
  });
  check('the other branch is not confused with it', /دبي|Dubai/i.test(await landedIn(dubaiLead)));
  check('the two forms do not land together', String(byName.branch) !== String(dubaiLead.branch));

  const nameless = await mapLeadToDraft({
    lead_id: '7400000000000001236',
    page_id: '7311119999922225555',
    page_name: 'Lead form copy 2',
    changes: [{ field: 'name', value: 'Ali' }, { field: 'phone_number', value: '0509999999' }],
  });
  check('an unmatched form is left unassigned, not guessed', !nameless.branch, String(nameless.branch));

  // The form outranks the customer's answer. Someone living in Dubai who
  // taps an Ajman ad belongs to Ajman's campaign: where they live is not
  // which branch is paying to reach them.
  const answered = await mapLeadToDraft({
    lead_id: '7400000000000001237',
    page_id: '7311119999922223333',
    page_name: 'تسجيل اهتمام — فرع عجمان',
    changes: [
      { field: 'name', value: 'هند' },
      { field: 'phone_number', value: '0501112222' },
      { field: 'الإمارة', value: 'دبي' },
    ],
  });
  check(
    'an Ajman form keeps its lead even when the customer answers Dubai',
    /عجمان|Ajman/i.test(await landedIn(answered)),
    await landedIn(answered),
  );
  check('decided by the form, and said so', answered.meta.branchVia === 'form name', answered.meta.branchVia);
  check('and the answer is still kept for the agent to see', answered.branchRaw === 'دبي', answered.branchRaw);
}

console.log('\nRouting — the subscribe routes exist only where they apply');

const { tiktokRouter, snapchatRouter } = await import('../src/modules/platforms/index.js');
const paths = (r) => r.stack.filter((l) => l.route).map((l) => l.route.path);
check('tiktok has /subscribe', paths(tiktokRouter).includes('/subscribe'), paths(tiktokRouter).join(' '));
check('tiktok has /subscription', paths(tiktokRouter).includes('/subscription'));
check('snapchat has neither', !paths(snapchatRouter).some((p) => p.startsWith('/subscri')), paths(snapchatRouter).join(' '));

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) console.log(failures.map((f) => `  - ${f}`).join('\n'));

await mongoose.disconnect();
process.exit(failures.length > 0 ? 1 : 0);
