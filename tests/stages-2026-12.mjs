/**
 * The eight changes of December 2026, checked through the API the way a
 * person uses it.
 *
 *   node tests/stages-2026-12.mjs
 *
 * Expects a seeded database and the API running on API_URL (default :5000).
 * Everything it creates is tagged and deleted at the end.
 *
 * 1 editing a lead's details, whatever it arrived as
 * 2 a day reckoned in Dubai, everywhere
 * 3 the customer file, grouped by number, and its payments
 * 4 imported lists kept out of the fresh pipeline
 * 5 every dashboard figure opening the records it counted
 * 6 the form deciding the branch, not the customer
 * 7 naming the source on upload
 * 8 telling the media buyer that a lead enrolled
 */
const API = process.env.API_URL ?? 'http://localhost:5000';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Tamkeen@2026';
const RUN = Date.now().toString().slice(-5);
const TAG = `STG${RUN}`;

/** A number no earlier run of this file can have used. */
const phoneFor = (n) => `97150${RUN}${n}`;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
}

async function call(token, method, path, body) {
  const res = await fetch(`${API}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, ok: res.ok, body: json };
}

async function login(email) {
  const res = await call(null, 'POST', '/auth/login', { email, password: PASSWORD });
  if (!res.ok) throw new Error(`Login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

const run = async () => {
  const admin = await login('admin@tamkeentraining.com');
  const buyer = await login('hassan.media@tamkeentraining.com');
  const agent = await login('ahmed.agent@tamkeentraining.com');
  const A = admin.accessToken;

  const branches = (await call(A, 'GET', '/branches')).body.data;
  const ajman = branches.find((b) => /ajman|عجمان/i.test(`${b.code} ${b.name?.en} ${b.name?.ar}`));
  const dubai = branches.find((b) => /dubai|دبي/i.test(`${b.code} ${b.name?.en} ${b.name?.ar}`));
  if (!ajman || !dubai) throw new Error('This database has no Ajman and Dubai branches to test against');

  const created = [];
  const makeLead = async (over = {}) => {
    const res = await call(A, 'POST', '/leads', {
      fullName: `${TAG} ${over.label ?? 'lead'}`,
      phone: over.phone,
      branch: String(over.branch ?? ajman._id),
      courseRaw: over.courseRaw,
      ...(over.extra ?? {}),
    });
    if (!res.ok) throw new Error(`Could not create a lead: ${JSON.stringify(res.body)}`);
    created.push(res.body.data._id);
    return res.body.data;
  };

  // ---------------------------------------------------------------- 1
  section('1 — a lead\u2019s details can be fixed, however it arrived');
  {
    const lead = await makeLead({ phone: phoneFor(1), courseRaw: 'KPI' });
    const edit = await call(A, 'PATCH', `/leads/${lead._id}`, {
      fullName: `${TAG} corrected`,
      courseRaw: 'دبلومة المحاسبة',
      countryRaw: 'الإمارات',
    });
    check('an edit is accepted', edit.ok, `status ${edit.status}`);
    const detail = (await call(A, 'GET', `/leads/${lead._id}`)).body.data;
    const after = detail.lead;
    check('the course is the new one', after.courseRaw === 'دبلومة المحاسبة', after.courseRaw);
    check('the country is kept', after.countryRaw === 'الإمارات', after.countryRaw);

    const acts = detail.activities ?? [];
    const note = acts.find((a) => a.note && a.note.includes('course'));
    check('the change is written to the timeline', Boolean(note), note?.note ?? 'no entry naming the field');
    check('and it names both values', Boolean(note?.note?.includes('→')), note?.note);
  }

  // ---------------------------------------------------------------- 2
  section('2 — a day is reckoned in Dubai, everywhere');
  {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
    const ov = await call(A, 'GET', `/dashboard/overview?from=${today}&to=${today}`);
    check('a single day is accepted as a plain date', ov.ok, `status ${ov.status}`);
    const r = ov.body?.data?.range;
    if (r) {
      const startsAt = new Date(r.from).toISOString();
      const endsAt = new Date(r.to).toISOString();
      check('it starts at Dubai midnight', startsAt.endsWith('T20:00:00.000Z'), startsAt);
      check('and ends a moment before the next', endsAt.endsWith('T19:59:59.999Z'), endsAt);
    } else {
      check('the range is reported back', false, 'no range in the response');
    }
    const list = await call(A, 'GET', `/leads?from=${today}&to=${today}`);
    check('the lead list takes the same plain dates', list.ok, `status ${list.status}`);
  }

  // ---------------------------------------------------------------- 3
  section('3 — one file per person, with what they paid');
  {
    const phone = phoneFor(3);
    const first = await makeLead({ phone, label: 'repeat', courseRaw: 'دبلومة الموارد البشرية', branch: ajman._id });

    // The same number again is refused by default — that is the protection
    // against two agents ringing one person — and allowed when somebody says
    // they mean it, which is what the customer file's own button does.
    const refused = await call(A, 'POST', '/leads', {
      fullName: `${TAG} repeat`, phone, branch: String(dubai._id), courseRaw: 'x',
    });
    check('a repeated number is refused by default', refused.status === 409, `status ${refused.status}`);

    const second = await makeLead({
      phone, label: 'repeat', courseRaw: 'دبلومة إدارة المشاريع', branch: dubai._id,
      extra: { anotherRegistration: true },
    });
    check('and allowed when it is a second registration', Boolean(second?._id));

    const profile = await call(A, 'GET', `/customers/${phone}`);
    check('the file is found by number', profile.ok, `status ${profile.status}`);
    const c = profile.body?.data;
    check('both registrations are on it', c?.registrations?.length === 2, String(c?.registrations?.length));
    const branchNames = (c?.registrations ?? []).map((r) => r.branch?.code).sort();
    check('and they keep their own branches', new Set(branchNames).size === 2, branchNames.join(','));

    const pay = async (lead, amount, method = 'cash') =>
      call(A, 'POST', '/customers/payments', { lead: String(lead._id), amount, method });

    check('a payment is recorded', (await pay(first, 7500, 'bank_transfer')).ok);
    await pay(second, 4000);
    check('a refund is recorded as a negative', (await pay(second, -500)).ok);

    const totals = (await call(A, 'GET', `/customers/${phone}`)).body.data.totals;
    check('payments add up across both branches', totals.paid === 11000, String(totals.paid));
    check('and the outstanding is the price less what came in', totals.outstanding === totals.value - 11000, `${totals.outstanding} vs ${totals.value - 11000}`);

    const asBuyer = await call(buyer.accessToken, 'POST', '/customers/payments', { lead: String(first._id), amount: 100 });
    check('a media buyer cannot take money', asBuyer.status === 403, `status ${asBuyer.status}`);

    const payments = (await call(A, 'GET', `/customers/${phone}`)).body.data.payments;
    const asAgent = await call(agent.accessToken, 'DELETE', `/customers/payments/${payments[0]._id}`);
    check('and only an admin can delete one', asAgent.status === 403, `status ${asAgent.status}`);

    const list = await call(A, 'GET', `/customers?search=${phone}`);
    check('the list groups them into one row', list.body?.data?.length === 1, String(list.body?.data?.length));
    check('showing two registrations', list.body?.data?.[0]?.registrations === 2, String(list.body?.data?.[0]?.registrations));
  }

  // ---------------------------------------------------------------- 4 and 7
  section('4 and 7 — an upload lands apart, and says where it came from');
  let importedPhone = phoneFor(4);
  {
    const res = await call(A, 'POST', '/leads/import', {
      rows: [{ name: `${TAG} walkin`, phone: importedPhone, course: 'دبلومة المحاسبة' }],
      branch: String(ajman._id),
      source: 'walk_in',
    });
    check('the import is accepted', res.ok, `status ${res.status}`);

    const fresh = await call(A, 'GET', `/leads?search=${importedPhone}`);
    check('it is not in the fresh list', (fresh.body?.data ?? []).length === 0, `${fresh.body?.data?.length} found`);

    const imported = await call(A, 'GET', `/leads?cold=true&search=${importedPhone}`);
    const row = imported.body?.data?.[0];
    check('it is in the imported list', Boolean(row), `${imported.body?.data?.length} found`);
    check('with the source it was given', row?.source === 'walk_in', row?.source);
    if (row) created.push(row._id);

    const plainPhone = phoneFor(5);
    await call(A, 'POST', '/leads/import', {
      rows: [{ name: `${TAG} plain`, phone: plainPhone }],
      branch: String(ajman._id),
    });
    const plain = (await call(A, 'GET', `/leads?cold=true&search=${plainPhone}`)).body?.data?.[0];
    check('and with no source given it still reads import', plain?.source === 'import', plain?.source);
    if (plain) created.push(plain._id);
  }

  // ---------------------------------------------------------------- 5
  section('5 — every figure opens the records it was counted from');
  {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
    const from = '2026-01-01';
    const ov = (await call(A, 'GET', `/dashboard/overview?from=${from}&to=${today}`)).body.data;
    const o = ov.overview ?? ov;

    for (const status of ['new', 'contacted', 'interested', 'enrolled']) {
      const figure = o.byStatus?.[status] ?? 0;
      const list = await call(A, 'GET', `/leads?from=${from}&to=${today}&status=${status}&limit=1`);
      const total = list.body?.pagination?.total;
      check(`"${status}" matches the list it opens`, figure === total, `dashboard ${figure}, list ${total}`);
    }

    const totalList = (await call(A, 'GET', `/leads?from=${from}&to=${today}&limit=1`)).body?.pagination?.total;
    check('and so does the total', o.totalLeads === totalList, `dashboard ${o.totalLeads}, list ${totalList}`);

    check('imported is reported separately', typeof o.imported === 'number', String(o.imported));
    check('with how many of them turned into interest', typeof o.promotedFromImported === 'number', String(o.promotedFromImported));

    const strip = (await call(A, 'GET', `/leads/stats/pipeline?from=${from}&to=${today}`)).body.data;
    check('the pipeline tabs are counted over the same range', strip.new === o.byStatus.new, `tabs ${strip.new}, dashboard ${o.byStatus.new}`);
  }

  // ---------------------------------------------------------------- 4b
  section('4 — interest moves an imported record into the live list');
  {
    const row = (await call(A, 'GET', `/leads?cold=true&search=${importedPhone}`)).body?.data?.[0];
    await call(A, 'PATCH', `/leads/${row._id}/status`, { status: 'contacted' });
    const moved = await call(A, 'PATCH', `/leads/${row._id}/status`, { status: 'interested' });
    check('the move to interested is accepted', moved.ok, `status ${moved.status}`);

    const after = (await call(A, 'GET', `/leads/${row._id}`)).body.data.lead;
    check('it is no longer in the imported pile', after.isCold === false, String(after.isCold));
    check('its source is untouched', after.source === 'walk_in', after.source);
    check('and when it moved is recorded', Boolean(after.promotedFromColdAt), String(after.promotedFromColdAt));

    const fresh = await call(A, 'GET', `/leads?search=${importedPhone}`);
    check('it now shows in the fresh list', (fresh.body?.data ?? []).length === 1, `${fresh.body?.data?.length} found`);
  }

  // ---------------------------------------------------------------- 8
  section('8 — the media buyer hears that a lead enrolled');
  {
    const lead = await makeLead({ phone: phoneFor(8), label: 'enrol', courseRaw: 'دبلومة إدارة المشاريع' });
    await call(A, 'PATCH', `/leads/${lead._id}`, { dealValue: 9000 });
    for (const s of ['contacted', 'interested', 'enrolled']) {
      // eslint-disable-next-line no-await-in-loop
      await call(A, 'PATCH', `/leads/${lead._id}/status`, { status: s });
    }
    await new Promise((r) => setTimeout(r, 1200));

    const mine = (await call(buyer.accessToken, 'GET', '/notifications?limit=25')).body?.data ?? [];
    const notice = mine.find((n) => n.lead === lead._id || n.lead?._id === lead._id);
    check('the branch media buyer is told', Boolean(notice), `${mine.length} notifications, none for this lead`);
    check('and it is an enrolment notice, not a status change', notice?.type === 'lead_enrolled', notice?.type);
    check('titled so it cannot be missed', /تم التسجيل بنجاح|Successfully registered/.test(`${notice?.title?.ar} ${notice?.title?.en}`), notice?.title?.ar);
    check('carrying the course', Boolean(notice?.body?.ar?.includes('دبلومة إدارة المشاريع')), notice?.body?.ar);
    check('and what it was worth', Boolean(notice?.body?.ar?.includes('9000')), notice?.body?.ar);

    const dupes = mine.filter((n) => (n.lead === lead._id || n.lead?._id === lead._id) && n.type === 'system');
    check('and no duplicate status notice for the same moment', dupes.length === 0, `${dupes.length} extra`);
  }

  // ---------------------------------------------------------------- tidy
  // There is no delete route for a lead — deliberately, since a CRM that can
  // lose a customer on a misclick is worse than one that keeps clutter — so
  // the teardown goes to the database, as the webhook tests do.
  section('tidying up');
  const mongoose = (await import('mongoose')).default;
  await mongoose.connect(process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm');
  const Lead = (await import('../src/models/Lead.js')).default;
  const Payment = (await import('../src/models/Payment.js')).default;
  const Activity = (await import('../src/models/Activity.js')).default;
  const Notification = (await import('../src/models/Notification.js')).default;

  const mine = await Lead.find({ fullName: new RegExp(TAG) }).select('_id').lean();
  const ids = mine.map((l) => l._id);
  await Payment.deleteMany({ lead: { $in: ids } });
  await Activity.deleteMany({ lead: { $in: ids } });
  await Notification.deleteMany({ lead: { $in: ids } });
  const gone = await Lead.deleteMany({ fullName: new RegExp(TAG) });
  await mongoose.disconnect();
  check('every record this run created is removed', gone.deletedCount >= created.length, `${gone.deletedCount} removed, ${created.length} tracked`);

  console.log(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m`);
  if (failures.length) {
    console.log('\nFailures:');
    failures.forEach((f) => console.log(`  • ${f}`));
  }
  process.exit(failed === 0 ? 0 : 1);
};

run().catch((err) => {
  console.error('\nTest run crashed:', err.message);
  process.exit(1);
});
