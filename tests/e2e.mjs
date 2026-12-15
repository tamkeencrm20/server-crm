const API = (process.env.API_URL ?? 'http://localhost:5000') + '/api';
const PW = 'Tamkeen@2026';
let pass = 0, fail = 0;

const ok = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label} ${extra}`); }
};

async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const login = async (email) => {
  const r = await call('/auth/login', { method: 'POST', body: { email, password: PW } });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${JSON.stringify(r.json)}`);
  return r.json.data;
};

console.log('\n=== 1. Authentication ===');
const admin = await login('admin@tamkeentraining.com');
ok('admin signs in', admin.accessToken && admin.user.role === 'admin');
ok('password hash is not returned', admin.user.passwordHash === undefined);

// The team leader rank is gone. A media buyer is now the only role below an
// admin that reads a whole branch, so the branch-wide checks run as one.
const buyerAjman = await login('hassan.media@tamkeentraining.com');
const agentAhmed = await login('ahmed.agent@tamkeentraining.com');
const agentLayla = await login('layla.agent@tamkeentraining.com');
ok('media buyer signs in', buyerAjman.user.role === 'media_buyer');
ok('agent signs in', agentAhmed.user.role === 'agent');

const bad = await call('/auth/login', { method: 'POST', body: { email: 'admin@tamkeentraining.com', password: 'wrong' } });
ok('wrong password is rejected', bad.status === 401, `got ${bad.status}`);

const noToken = await call('/leads');
ok('unauthenticated request is rejected', noToken.status === 401, `got ${noToken.status}`);

console.log('\n=== 2. Reference data ===');
const branches = await call('/branches', { token: admin.accessToken });
ok('two branches seeded', branches.json.data.length === 2);
const ajman = branches.json.data.find((b) => b.code === 'ajman');
const dubai = branches.json.data.find((b) => b.code === 'dubai');

// No course catalogue any more: a lead's course is the text the ad asked for.
const coursesGone = await call('/courses', { token: admin.accessToken });
ok('the course catalogue is gone', coursesGone.status === 404, `got ${coursesGone.status}`);

console.log('\n=== 3. Round-robin distribution (the 2-2-2 rule) ===');
// Ajman has exactly 3 agents. Nine leads should land 3 / 3 / 3.
const names = ['Mohammed A', 'Noura B', 'Saeed C', 'Hind D', 'Tariq E', 'Reem F', 'Jassim G', 'Maha H', 'Bilal I'];
const created = [];
for (let i = 0; i < names.length; i++) {
  const r = await call('/leads', {
    method: 'POST',
    token: admin.accessToken,
    body: {
      fullName: names[i],
      phone: `05012345${String(i).padStart(2, '0')}`,
      branch: ajman._id,
      source: i % 2 ? 'meta_instagram' : 'meta_facebook',
      courseRaw: 'مؤشرات قياس الأداء KPI',
    },
  });
  if (r.status !== 201) { console.log('   create failed:', r.status, JSON.stringify(r.json)); break; }
  created.push(r.json.data);
}
ok('nine Meta leads created', created.length === 9, `got ${created.length}`);
ok('the course name from the ad is kept',
  created.every((c) => c.courseRaw === 'مؤشرات قياس الأداء KPI'),
  JSON.stringify(created.map((c) => c.courseRaw).slice(0, 3)));

// Distribution stands down between 01:00 and 07:00 Dubai time, so overnight
// the right answer is nine leads waiting in the queue rather than nine owners.
const { isQuietHours } = await import('../src/utils/businessHours.js');
const quiet = isQuietHours();

let owners = created.map((c) => c.assignedTo);

if (quiet) {
  ok('during the overnight pause nothing is handed out',
    created.every((c) => !c.assignedTo), JSON.stringify(owners));

  // Then run the morning's sweep by hand, so the rest of the suite has a
  // distributed pipeline to check whatever time it is run.
  const mongoose = (await import('mongoose')).default;
  const { distributeUnassigned } = await import('../src/services/distribution.service.js');
  await mongoose.connect(process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm');
  const sweep = await distributeUnassigned({}, 200, { now: new Date('2026-03-02T09:00:00Z') });
  await mongoose.disconnect();
  console.log(`   (overnight: swept ${sweep.assigned}/${sweep.total} by hand)`);

  const after = await call('/leads?limit=100', { token: admin.accessToken });
  const byId = new Map((after.json.data ?? []).map((l) => [String(l._id), l]));
  owners = created.map((c) => byId.get(String(c._id))?.assignedTo?._id ?? byId.get(String(c._id))?.assignedTo);
}

ok('every lead got an owner', owners.every(Boolean), JSON.stringify(owners));

const tally = {};
owners.filter(Boolean).forEach((o) => { tally[String(o)] = (tally[String(o)] ?? 0) + 1; });
console.log('   distribution:', JSON.stringify(tally));
const counts = Object.values(tally).sort();
ok('spread evenly 3/3/3 across the three Ajman agents',
  counts.length === 3 && counts.every((n) => n === 3), JSON.stringify(counts));

console.log('\n=== 4. Duplicate protection ===');
// Manual entry refuses a duplicate outright rather than merging it quietly,
// so the agent is told who already has the person.
const dup = await call('/leads', {
  method: 'POST', token: admin.accessToken,
  body: { fullName: 'Mohammed A again', phone: '0501234500', branch: ajman._id, source: 'phone' },
});
ok('same phone is recognised as a duplicate',
  dup.status === 409 && dup.json?.error?.code === 'DUPLICATE_LEAD', JSON.stringify(dup.json));

const dupIntl = await call('/leads', {
  method: 'POST', token: admin.accessToken,
  body: { fullName: 'Mohammed A intl', phone: '+971 50 123 4500', branch: ajman._id, source: 'phone' },
});
ok('same number in international format is also caught',
  dupIntl.status === 409, `status ${dupIntl.status}`);

console.log('\n=== 5. Role scoping ===');
const adminLeads = await call('/leads?limit=100', { token: admin.accessToken });
const buyerLeads = await call('/leads?limit=100', { token: buyerAjman.accessToken });
const ahmedLeads = await call('/leads?limit=100', { token: agentAhmed.accessToken });
const laylaLeads = await call('/leads?limit=100', { token: agentLayla.accessToken });

ok('admin sees all 9 leads', adminLeads.json.pagination.total === 9, `got ${adminLeads.json.pagination.total}`);
ok('Ajman media buyer sees all 9 Ajman leads', buyerLeads.json.pagination.total === 9, `got ${buyerLeads.json.pagination.total}`);
ok('Ajman agent sees only his own 3', ahmedLeads.json.pagination.total === 3, `got ${ahmedLeads.json.pagination.total}`);
ok('Dubai agent sees none of the Ajman leads', laylaLeads.json.pagination.total === 0, `got ${laylaLeads.json.pagination.total}`);

const crossBranch = await call(`/leads?branch=${ajman._id}`, { token: agentLayla.accessToken });
ok('Dubai agent cannot filter into Ajman', crossBranch.json.pagination.total === 0);

const dashAsAgent = await call('/dashboard/branches', { token: agentAhmed.accessToken });
ok('agent is blocked from branch comparison', dashAsAgent.status === 403, `got ${dashAsAgent.status}`);

console.log('\n=== 6. Pipeline transitions ===');
const myLead = ahmedLeads.json.data[0];
const st1 = await call(`/leads/${myLead._id}/status`, { method: 'PATCH', token: agentAhmed.accessToken, body: { status: 'contacted', note: 'Called, interested in KPI' } });
ok('new -> contacted allowed', st1.status === 200, JSON.stringify(st1.json));
ok('firstContactedAt was stamped', Boolean(st1.json.data?.firstContactedAt));
ok('contactAttempts incremented', st1.json.data?.contactAttempts === 1);

const illegal = await call(`/leads/${ahmedLeads.json.data[1]._id}/status`, { method: 'PATCH', token: agentAhmed.accessToken, body: { status: 'enrolled' } });
ok('new -> enrolled is refused', illegal.status === 400 && illegal.json.error.code === 'INVALID_TRANSITION', JSON.stringify(illegal.json));

const noDate = await call(`/leads/${myLead._id}/status`, { method: 'PATCH', token: agentAhmed.accessToken, body: { status: 'follow_up' } });
ok('follow_up without a date is refused', noDate.status === 400 && noDate.json.error.code === 'FOLLOW_UP_DATE_REQUIRED');

const withDate = await call(`/leads/${myLead._id}/status`, { method: 'PATCH', token: agentAhmed.accessToken, body: { status: 'follow_up', nextFollowUpAt: new Date(Date.now() + 86400000).toISOString(), note: 'Call back tomorrow' } });
ok('follow_up with a date is accepted', withDate.status === 200);

const enrol = await call(`/leads/${myLead._id}/status`, { method: 'PATCH', token: agentAhmed.accessToken, body: { status: 'enrolled', dealValue: 3500, note: 'Paid in full' } });
ok('follow_up -> enrolled allowed', enrol.status === 200);
ok('enrolledAt stamped and deal value stored', Boolean(enrol.json.data?.enrolledAt) && enrol.json.data?.dealValue === 3500);

const foreign = await call(`/leads/${myLead._id}/status`, { method: 'PATCH', token: agentLayla.accessToken, body: { status: 'closed' } });
ok('another agent cannot touch this lead', foreign.status === 403, `got ${foreign.status}`);

console.log('\n=== 7. Activity timeline ===');
const detail = await call(`/leads/${myLead._id}`, { token: agentAhmed.accessToken });
const types = detail.json.data.activities.map((a) => a.type);
console.log('   timeline:', types.join(' <- '));
ok('assignment + status changes are all logged', types.filter(t => t === 'status_change').length === 3 && types.includes('assignment'));

const note = await call(`/leads/${myLead._id}/activities`, { method: 'POST', token: agentAhmed.accessToken, body: { type: 'call', note: 'Confirmed start date', callOutcome: 'answered', callDurationSeconds: 180 } });
ok('agent can log a call', note.status === 201);

const spoof = await call(`/leads/${myLead._id}/activities`, { method: 'POST', token: agentAhmed.accessToken, body: { type: 'status_change', note: 'fake' } });
ok('client cannot forge a status_change entry', spoof.status === 400);

console.log('\n=== 8. Reassignment + audit trail ===');
const target = ahmedLeads.json.data[1];
// Reassignment is an admin's to do now that nothing sits between a branch
// and the administration.
const reassign = await call(`/leads/${target._id}/assign`, { method: 'POST', token: admin.accessToken, body: { agentId: laylaLeads.json.data.length ? agentLayla.user.id : agentAhmed.user.id } });
const buyerAssign = await call(`/leads/${target._id}/assign`, { method: 'POST', token: buyerAjman.accessToken, body: { agentId: agentAhmed.user.id } });
ok('a media buyer cannot reassign', buyerAssign.status === 403, `got ${buyerAssign.status}`);
const audit = await call(`/leads/${target._id}/assignments`, { token: admin.accessToken });
ok('assignment history is readable by an admin', audit.status === 200 && audit.json.data.length >= 1, JSON.stringify(audit.json).slice(0, 200));
console.log('   audit reason:', audit.json.data?.[0]?.reason);

const agentAudit = await call(`/leads/${myLead._id}/assignments`, { token: agentAhmed.accessToken });
ok('agent cannot read the distribution audit', agentAudit.status === 403, `got ${agentAudit.status}`);

console.log('\n=== 9. Availability gate ===');
await call('/users/me/availability', { method: 'PATCH', token: agentAhmed.accessToken, body: { isAvailable: false } });
const offshiftIds = [];
for (let i = 0; i < 4; i++) {
  const r = await call('/leads', {
    method: 'POST',
    token: admin.accessToken,
    body: { fullName: `Offshift ${i}`, phone: `05099887${String(i).padStart(2, '0')}`, branch: ajman._id, source: 'phone' },
  });
  if (r.json.data?._id) offshiftIds.push(String(r.json.data._id));
}

if (quiet) {
  const mongoose = (await import('mongoose')).default;
  const { distributeUnassigned } = await import('../src/services/distribution.service.js');
  await mongoose.connect(process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm');
  await distributeUnassigned({}, 200, { now: new Date('2026-03-02T09:00:00Z') });
  await mongoose.disconnect();
}

const offshiftLeads = await call('/leads?limit=100', { token: admin.accessToken });
const offshiftById = new Map((offshiftLeads.json.data ?? []).map((l) => [String(l._id), l]));
const afterOff = offshiftIds.map((id) => offshiftById.get(id)?.assignedTo?.name ?? null);
console.log('   went to:', JSON.stringify(afterOff));
ok('an unavailable agent receives nothing', !afterOff.includes('Ahmed Mansour'), JSON.stringify(afterOff));
ok('the two remaining agents split them', new Set(afterOff.filter(Boolean)).size === 2, JSON.stringify(afterOff));
await call('/users/me/availability', { method: 'PATCH', token: agentAhmed.accessToken, body: { isAvailable: true } });

console.log('\n=== 10. Dashboard KPIs ===');
const ov = await call('/dashboard/overview', { token: admin.accessToken });
const o = ov.json.data.overview;
console.log(`   total=${o.totalLeads} enrolled=${o.enrolled} revenue=${o.revenue} response=${o.responseRate}% avg=${o.avgResponseMinutes}min`);
// 9 from the round-robin section + 4 from the availability gate. The
// conversion-rate headline was dropped from this payload by request.
ok('overview returns real numbers', o.totalLeads === 13 && o.enrolled === 1, `total=${o.totalLeads} enrolled=${o.enrolled}`);
ok('the conversion-rate headline is gone', o.conversionRate === undefined, String(o.conversionRate));
ok('revenue attributed from the enrolment', o.revenue === 3500, `got ${o.revenue}`);
ok('trend has one point per day', ov.json.data.trend.length === 30, `got ${ov.json.data.trend.length}`);

const agents = await call('/dashboard/agents', { token: buyerAjman.accessToken });
ok('agent leaderboard is scoped to the branch', agents.json.data.length === 3, `got ${agents.json.data.length}`);
console.log('   top agent:', JSON.stringify(agents.json.data[0]?.name), agents.json.data[0]?.leads, 'leads');

const branchPerf = await call('/dashboard/branches', { token: admin.accessToken });
ok('branch comparison works for admin', branchPerf.status === 200);

const sources = await call('/dashboard/sources', { token: admin.accessToken });
ok('source breakdown splits fb/ig', sources.json.data.bySource.length >= 2, JSON.stringify(sources.json.data.bySource));

console.log('\n=== 11. Notifications ===');
const notifs = await call('/notifications', { token: agentAhmed.accessToken });
ok('agent received lead-assigned notifications', notifs.json.pagination.total >= 3, `got ${notifs.json.pagination.total}`);
ok('notifications are bilingual', Boolean(notifs.json.data[0]?.title?.ar && notifs.json.data[0]?.title?.en), JSON.stringify(notifs.json.data[0]?.title));
console.log('   sample:', notifs.json.data[0]?.title?.ar, '|', notifs.json.data[0]?.title?.en);

const enrolNotif = await call('/notifications', { token: buyerAjman.accessToken });
ok('the media buyer was told about the enrolment', enrolNotif.json.data.some((n) => n.type === 'lead_enrolled'));

console.log('\n=== 12. Meta webhook security ===');
const wh = await fetch(`${API}/meta/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ object: 'page', entry: [] }) });
ok('unsigned webhook delivery is rejected', wh.status === 401, `got ${wh.status}`);

const verifyBad = await fetch(`${API}/meta/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`);
ok('webhook verification with a bad token is rejected', verifyBad.status === 403, `got ${verifyBad.status}`);

console.log(`\n${'='.repeat(46)}`);
console.log(`  ${pass} passed, ${fail} failed`);
console.log('='.repeat(46));
process.exit(fail ? 1 : 0);
