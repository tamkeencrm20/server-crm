/**
 * Checks for the November 2026 update: notifications, the overnight pause and
 * the ten-minute response rule, the removal of the course catalogue, the
 * manager's workload panel, campaign analytics, and the removal of the
 * test-lead feature.
 *
 *   node tests/update-2026-11.mjs
 *
 * Expects a seeded database and the API running on API_URL (default :5000).
 * Run it against a disposable database — it creates and reassigns leads.
 */
import mongoose from 'mongoose';

const API = process.env.API_URL ?? 'http://localhost:5000';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Tamkeen@2026';
const MONGO = process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm';

let passed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

async function call(token, method, path, body) {
  const res = await fetch(`${API}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}

const login = async (email) => {
  const r = await call(null, 'POST', '/auth/login', { email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
};

let phoneSeq = 0;
const stamp = Date.now().toString().slice(-6);
const nextPhone = () => `056${String(phoneSeq++).padStart(2, '0')}${stamp}`;

async function main() {
  console.log(`Testing ${API}`);
  await mongoose.connect(MONGO);
  const db = mongoose.connection.db;

  const admin = await login('admin@tamkeentraining.com');
  // Was the Ajman team leader. That rank no longer exists, and everything it
  // did here — entering a lead, handing one to an agent, reading the
  // assignable list — is an admin's now.
  const leader = admin;
  const buyer = await login('hassan.media@tamkeentraining.com');
  const agent = await login('ahmed.agent@tamkeentraining.com');

  const branches = (await call(admin.accessToken, 'GET', '/branches')).body.data;
  const ajman = branches.find((b) => b.code === 'ajman');
  const dubai = branches.find((b) => b.code === 'dubai');

  // ---- 3. The course catalogue is gone ------------------------------------
  section('3 — the courses section is gone');

  const coursesApi = await call(admin.accessToken, 'GET', '/courses');
  check('GET /api/courses no longer exists', coursesApi.status === 404, `got ${coursesApi.status}`);

  const collections = (await db.listCollections().toArray()).map((c) => c.name);
  check('no courses collection is created', !collections.includes('courses'), collections.join(', '));

  const named = await call(leader.accessToken, 'POST', '/leads', {
    fullName: 'عميل اسم الدورة',
    phone: nextPhone(),
    branch: ajman._id,
    source: 'phone',
    courseRaw: 'مؤشرات قياس الأداء KPI',
    autoAssign: false,
  });
  check('a lead stores the course name from the ad', named.body?.data?.courseRaw === 'مؤشرات قياس الأداء KPI',
    JSON.stringify(named.body?.data?.courseRaw ?? named.body));

  const byName = await call(leader.accessToken, 'GET',
    `/leads?courseRaw=${encodeURIComponent('مؤشرات قياس الأداء KPI')}`);
  check('leads can be filtered by that course name',
    (byName.body?.data ?? []).some((l) => l._id === named.body?.data?._id),
    `${byName.body?.data?.length ?? 0} row(s)`);

  // A regex metacharacter in the filter must be matched literally, not run.
  const literal = await call(leader.accessToken, 'GET', '/leads?courseRaw=.%2A');
  check('the course filter does not execute regex input',
    literal.status === 200 && (literal.body?.data ?? []).length === 0,
    `${literal.status} / ${literal.body?.data?.length} row(s)`);

  // ---- 6. The test-lead feature is gone ----------------------------------
  section('6 — the test-lead feature is gone');

  for (const path of ['/meta/simulate-lead', '/tiktok/simulate-lead', '/snapchat/simulate-lead']) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(admin.accessToken, 'POST', path, { fullName: 'x y', phone: nextPhone() });
    check(`POST ${path} is gone`, r.status === 404, `got ${r.status}`);
  }

  // ---- 2. Quiet hours and the ten-minute rule ----------------------------
  section('2 — the overnight pause and the ten-minute rule');

  const { isQuietHours, nextDistributionTime } = await import('../src/utils/businessHours.js');
  const { DISTRIBUTION_QUIET_HOURS, LEAD_RESPONSE_MINUTES } = await import('../src/config/constants.js');

  const dubaiHour = (iso) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', hour12: false });
  const cases = [
    ['2026-03-01T21:00:00Z', true],  // 01:00 Dubai
    ['2026-03-01T22:30:00Z', true],  // 02:30
    ['2026-03-02T02:59:00Z', true],  // 06:59
    ['2026-03-02T03:00:00Z', false], // 07:00
    ['2026-03-02T09:00:00Z', false], // 13:00
    ['2026-03-01T20:59:00Z', false], // 00:59
  ];
  for (const [iso, expected] of cases) {
    check(`${dubaiHour(iso)}:xx Dubai paused=${expected}`, isQuietHours(new Date(iso)) === expected);
  }
  check('the pause is 01:00–07:00',
    DISTRIBUTION_QUIET_HOURS.startHour === 1 && DISTRIBUTION_QUIET_HOURS.endHour === 7,
    JSON.stringify(DISTRIBUTION_QUIET_HOURS));
  check('the response deadline is 10 minutes', LEAD_RESPONSE_MINUTES === 10, String(LEAD_RESPONSE_MINUTES));
  check('distribution resumes at 07:00 Dubai',
    dubaiHour(nextDistributionTime(new Date('2026-03-01T22:30:00Z')).toISOString()) === '07');

  // The engine itself, not just the clock: assignLead must refuse during the
  // window and must not refuse outside it.
  const { assignLead, reassignLateLeads } = await import('../src/services/distribution.service.js');
  const Lead = (await import('../src/models/Lead.js')).default;
  const businessHours = await import('../src/utils/businessHours.js');

  // Two fixed instants, so these checks give the same answer at any hour of
  // the real day: 02:30 and 13:00 in Dubai.
  const NIGHT = new Date('2026-03-01T22:30:00Z');
  const DAY = new Date('2026-03-02T09:00:00Z');
  void businessHours;

  const quietLead = await Lead.create({
    fullName: 'عميل وقت الإيقاف', phone: nextPhone(), branch: ajman._id, source: 'phone',
  });

  const paused = await assignLead(quietLead, { now: NIGHT });
  check('assignLead refuses to distribute at 02:30 Dubai',
    paused.assigned === false && paused.reason === 'Quiet hours', JSON.stringify(paused));

  const refusal = await db.collection('assignments').findOne({ lead: quietLead._id, succeeded: false });
  check('the refusal is written to the audit trail',
    Boolean(refusal) && /outside working hours/.test(refusal.failureReason ?? ''),
    JSON.stringify(refusal?.failureReason));

  const allowed = await assignLead(quietLead, { now: DAY });
  check('and distributes the same lead at 13:00 Dubai',
    allowed.assigned === true, JSON.stringify(allowed));

  const forced = await Lead.create({
    fullName: 'توزيع يدوي ليلاً', phone: nextPhone(), branch: ajman._id, source: 'phone',
  });
  check('an admin can still distribute by hand during the pause',
    (await assignLead(forced, { now: NIGHT, force: true })).assigned === true);

  // The late-lead sweep: an untouched lead older than the deadline moves on.
  const target = await Lead.findById(named.body.data._id);
  const [a1] = (await call(leader.accessToken, 'GET', `/users/assignable?branch=${ajman._id}`)).body.data;
  const handed = await call(leader.accessToken, 'POST', `/leads/${target._id}/assign`, { agentId: a1._id });
  check('the lead can be handed to an agent', handed.status === 200, `status ${handed.status}`);

  const assignedAt = new Date(DAY.getTime() - (LEAD_RESPONSE_MINUTES + 2) * 60000);
  await Lead.updateOne(
    { _id: target._id },
    { $set: { assignedAt, status: 'new', contactAttempts: 0, firstContactedAt: null } },
  );

  check('the sweep stands down during the pause',
    (await reassignLateLeads({ now: NIGHT })).paused === true);

  const sweep = await reassignLateLeads({ now: DAY });
  const afterSweep = await Lead.findById(target._id).lean();

  check('a lead with no status change in 10 minutes is counted as late',
    sweep.late >= 1, JSON.stringify(sweep));
  check('it leaves the agent who sat on it',
    String(afterSweep.assignedTo ?? '') !== String(a1._id), `still with ${afterSweep.assignedTo}`);
  check('the previous owner is recorded on the lead',
    (afterSweep.previousAssignees ?? []).map(String).includes(String(a1._id)),
    JSON.stringify(afterSweep.previousAssignees));
  check('the hand-over is written to the audit trail',
    Boolean(await db.collection('assignments').findOne({
      lead: target._id, succeeded: true, reason: /late_reassignment/,
    })));

  // A lead that has been round the team is parked, not passed on for ever.
  const roundRobin = await Lead.findById(target._id);
  const everyone = (await call(leader.accessToken, 'GET', `/users/assignable?branch=${ajman._id}`)).body.data;
  let passes = 1;
  for (let n = 0; n < 6 && passes < 5; n += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Lead.updateOne(
      { _id: roundRobin._id },
      { $set: { assignedAt, status: 'new', contactAttempts: 0, firstContactedAt: null } },
    );
    // eslint-disable-next-line no-await-in-loop
    await reassignLateLeads({ now: DAY });
    // eslint-disable-next-line no-await-in-loop
    const state = await Lead.findById(roundRobin._id).lean();
    passes = (state.previousAssignees ?? []).length;
    if (state.assignedTo === null) break;
  }
  const parked = await Lead.findById(roundRobin._id).lean();
  // Parked either because the cap was reached or because the branch ran out
  // of agents who had not already had it. Both end the same way: back in the
  // queue, with the administration told.
  check('a lead nobody answers ends up back in the unassigned queue',
    parked.assignedTo === null,
    `owner=${parked.assignedTo} passes=${(parked.previousAssignees ?? []).length} agents=${everyone.length}`);
  check('and it keeps the record of everyone who had it',
    (parked.previousAssignees ?? []).length >= 2, String((parked.previousAssignees ?? []).length));

  // ---- 1. Notifications ---------------------------------------------------
  section('1 — who gets told');

  const before = (await call(buyer.accessToken, 'GET', '/notifications?limit=50')).body;
  const beforeCount = before?.data?.length ?? 0;

  const arrival = await call(leader.accessToken, 'POST', '/leads', {
    fullName: 'عميل الإشعارات', phone: nextPhone(), branch: ajman._id, source: 'phone', courseRaw: 'إدارة المشاريع',
  });
  check('a lead can still be created', arrival.status === 201, JSON.stringify(arrival.body?.error ?? ''));

  // Notifications are fired and forgotten, so give them a moment to land.
  await new Promise((r) => setTimeout(r, 1200));

  const buyerNotes = (await call(buyer.accessToken, 'GET', '/notifications?limit=50')).body?.data ?? [];
  check('the media buyer is told a lead arrived', buyerNotes.length > beforeCount,
    `${beforeCount} -> ${buyerNotes.length}`);

  const leadId = arrival.body?.data?._id;

  // Inside the overnight pause the lead is deliberately left unassigned, so
  // give it an owner by hand — the alerts under test are about assignment and
  // status, not about distribution.
  if (!arrival.body?.data?.assignedTo) {
    await call(leader.accessToken, 'POST', `/leads/${leadId}/assign`, { agentId: a1._id });
  }
  const detailBody = (await call(leader.accessToken, 'GET', `/leads/${leadId}`)).body?.data;
  const assignedTo = detailBody?.lead?.assignedTo?._id ?? arrival.body?.data?.assignedTo;

  check('a lead always ends up with an owner for this check', Boolean(assignedTo), String(assignedTo));

  if (assignedTo) {
    const owner = await mongoose.connection.db.collection('users').findOne({ _id: new mongoose.Types.ObjectId(String(assignedTo)) });
    const ownerSession = await login(owner.email);
    const ownerNotes = (await call(ownerSession.accessToken, 'GET', '/notifications?limit=20')).body?.data ?? [];
    check('the agent it went to is told directly',
      ownerNotes.some((n) => String(n.lead?._id ?? n.lead) === String(leadId)),
      `${ownerNotes.length} notification(s)`);

    const moved = await call(ownerSession.accessToken, 'PATCH', `/leads/${leadId}/status`, { status: 'contacted' });
    check('the owner can move the status', moved.status === 200, JSON.stringify(moved.body?.error ?? ''));

    await new Promise((r) => setTimeout(r, 1200));
    const leaderNotes = (await call(leader.accessToken, 'GET', '/notifications?limit=20')).body?.data ?? [];
    check('the team leader is told about the status change',
      leaderNotes.some((n) => String(n.lead?._id ?? n.lead) === String(leadId)),
      `${leaderNotes.length} notification(s)`);
  }

  check('a device can be registered for push',
    (await call(agent.accessToken, 'POST', '/devices', { token: `test-token-for-push-registration-${stamp}`, platform: 'web' })).status < 300);

  // ---- 4. The manager's panel and the media buyer's accounts -------------
  section('4 — the workload panel');

  const overview = (await call(admin.accessToken, 'GET', '/dashboard/overview')).body?.data?.overview ?? {};
  check('the conversion-rate headline is gone', !('conversionRate' in overview), JSON.stringify(Object.keys(overview)));
  check('the headline numbers are still there',
    typeof overview.totalLeads === 'number' && typeof overview.unassigned === 'number');

  const workload = await call(leader.accessToken, 'GET', '/dashboard/workload');
  check('GET /dashboard/workload answers a leader', workload.status === 200, String(workload.status));
  const wl = workload.body?.data;
  check('it reports per-agent counts',
    Array.isArray(wl?.agents) && wl.agents.every((a) =>
      ['assigned', 'unanswered', 'late', 'overdueFollowUps', 'pending'].every((k) => typeof a[k] === 'number')),
    JSON.stringify(wl?.agents?.[0] ?? null));
  check('it reports a summary with the deadline used',
    wl?.summary?.responseMinutes === LEAD_RESPONSE_MINUTES, JSON.stringify(wl?.summary));
  check('it flags who needs attention',
    (wl?.agents ?? []).every((a) => typeof a.needsAttention === 'boolean'));

  // A lead nobody ever called has no firstContactedAt field at all, and a
  // missing field is not null to the aggregation framework. Contacted and
  // never-contacted must still add up to the leads assigned.
  const sums = (wl?.agents ?? []).every((a) => a.contacted + a.unanswered <= a.assigned);
  check('contacted and unanswered do not double-count', sums,
    JSON.stringify((wl?.agents ?? []).map((a) => [a.name, a.assigned, a.contacted, a.unanswered])));

  const leaderboard = (await call(leader.accessToken, 'GET', '/dashboard/agents')).body?.data ?? [];
  const byId = new Map((wl?.agents ?? []).map((a) => [String(a.agentId), a]));
  check('the leaderboard agrees with the workload panel on who was contacted',
    leaderboard.every((row) => {
      const mine = byId.get(String(row.agentId));
      return !mine || row.contacted === mine.contacted;
    }),
    JSON.stringify(leaderboard.map((r) => [r.name, r.contacted])));

  const buyerWorkload = await call(buyer.accessToken, 'GET', '/dashboard/workload');
  check('the media buyer may read it too', buyerWorkload.status === 200, String(buyerWorkload.status));
  check('and only for their own branch',
    (buyerWorkload.body?.data?.agents ?? []).every((a) => !a.branch?.code || a.branch.code === 'ajman'),
    JSON.stringify((buyerWorkload.body?.data?.agents ?? []).map((a) => a.branch?.code)));

  const agentWorkload = await call(agent.accessToken, 'GET', '/dashboard/workload');
  check('an agent may not read it', agentWorkload.status === 403, String(agentWorkload.status));

  const oneAgent = await call(leader.accessToken, 'GET', `/dashboard/workload?agent=${a1._id}`);
  check('it can be narrowed to one agent',
    oneAgent.status === 200 && (oneAgent.body?.data?.agents ?? []).every((a) => String(a.agentId) === String(a1._id)),
    JSON.stringify(oneAgent.body?.data?.agents?.map((a) => a.name)));

  // An admin reads every branch; the branch-bound check belongs to a role
  // that is bound to one, which is now the media buyer.
  const crossBranch = await call(buyer.accessToken, 'GET', `/dashboard/workload?branch=${dubai._id}`);
  check('a media buyer cannot aggregate another branch', crossBranch.status === 403, String(crossBranch.status));

  // An admin narrowing to one branch. The id arrives as a string, and
  // Mongoose casts it for find() but not inside an aggregation pipeline — so
  // this used to empty every aggregated figure on the page while the plain
  // counts beside them stayed right.
  const allBranches = (await call(admin.accessToken, 'GET', '/dashboard/overview')).body?.data?.overview;
  const ajmanOnly = (await call(admin.accessToken, 'GET', `/dashboard/overview?branch=${ajman._id}`)).body?.data?.overview;
  const dubaiOnly = (await call(admin.accessToken, 'GET', `/dashboard/overview?branch=${dubai._id}`)).body?.data?.overview;

  check('filtering by branch does not empty the dashboard',
    ajmanOnly?.totalLeads > 0, `ajman total=${ajmanOnly?.totalLeads} of ${allBranches?.totalLeads}`);
  check('each branch is a part of the whole, not the whole',
    ajmanOnly?.totalLeads <= allBranches?.totalLeads,
    `${ajmanOnly?.totalLeads} vs ${allBranches?.totalLeads}`);
  // Not every lead has a branch — one whose form never said, and that the
  // webhook could not resolve, waits in the queue belonging to neither. So
  // the two branches account for everything except those.
  const homeless = await db.collection('leads').countDocuments({
    branch: null,
    isDuplicate: false,
    isTest: { $ne: true },
  });
  check('the two branches account for every lead that has one',
    (ajmanOnly?.totalLeads ?? 0) + (dubaiOnly?.totalLeads ?? 0) + homeless === allBranches?.totalLeads,
    `${ajmanOnly?.totalLeads} + ${dubaiOnly?.totalLeads} + ${homeless} != ${allBranches?.totalLeads}`);
  check('the status breakdown is filtered too, not just the total',
    (ajmanOnly?.byStatus?.new ?? 0) + (dubaiOnly?.byStatus?.new ?? 0) <= (allBranches?.byStatus?.new ?? 0) &&
      (ajmanOnly?.byStatus?.new ?? 0) < (allBranches?.byStatus?.new ?? 0),
    `${ajmanOnly?.byStatus?.new} + ${dubaiOnly?.byStatus?.new} vs ${allBranches?.byStatus?.new}`);

  const ajmanSources = (await call(admin.accessToken, 'GET', `/dashboard/sources?branch=${ajman._id}`)).body?.data;
  check('the source breakdown survives a branch filter',
    Array.isArray(ajmanSources?.bySource) && ajmanSources.bySource.length > 0,
    JSON.stringify(ajmanSources?.bySource));

  section('4 — the media buyer staffs the branch');

  const newAgent = {
    name: 'سيلز جديد من الميديا باير',
    email: `buyer.made.agent.${stamp}@tamkeentraining.com`,
    password: 'Tamkeen@2026',
    role: 'agent',
  };
  const madeAgent = await call(buyer.accessToken, 'POST', '/users', newAgent);
  check('a media buyer can create a sales agent', madeAgent.status === 201,
    `${madeAgent.status} ${JSON.stringify(madeAgent.body?.error ?? '')}`);
  check('the new agent lands in the buyer’s own branch',
    String(madeAgent.body?.data?.branch) === String(ajman._id), String(madeAgent.body?.data?.branch));

  // The team leader rank is gone, so there is nothing above an agent for a
  // media buyer to appoint — and the retired name must not be accepted back.
  const madeLeader = await call(buyer.accessToken, 'POST', '/users', {
    ...newAgent, email: `buyer.made.leader.${stamp}@tamkeentraining.com`, role: 'team_leader',
  });
  check('the retired role is refused outright', madeLeader.status === 400, String(madeLeader.status));

  const madeAdmin = await call(buyer.accessToken, 'POST', '/users', {
    ...newAgent, email: `buyer.made.admin.${stamp}@tamkeentraining.com`, role: 'admin',
  });
  check('a media buyer cannot create an admin', madeAdmin.status === 403, String(madeAdmin.status));

  const madeBuyer = await call(buyer.accessToken, 'POST', '/users', {
    ...newAgent, email: `buyer.made.buyer.${stamp}@tamkeentraining.com`, role: 'media_buyer',
  });
  check('a media buyer cannot create another media buyer', madeBuyer.status === 403, String(madeBuyer.status));

  const otherBranch = await call(buyer.accessToken, 'POST', '/users', {
    ...newAgent, email: `buyer.other.branch.${stamp}@tamkeentraining.com`, role: 'agent', branch: dubai._id,
  });
  check('a media buyer cannot staff another branch',
    otherBranch.status === 201 && String(otherBranch.body?.data?.branch) === String(ajman._id),
    `${otherBranch.status} branch=${otherBranch.body?.data?.branch}`);

  const agentCreating = await call(agent.accessToken, 'POST', '/users', {
    ...newAgent, email: `agent.made.${stamp}@tamkeentraining.com`, role: 'agent',
  });
  check('a sales agent still cannot create accounts', agentCreating.status === 403, String(agentCreating.status));

  const selfEdit = await call(buyer.accessToken, 'PATCH', `/users/${buyer.user._id}`, { name: 'promoted' });
  check('a media buyer cannot edit their own account from the directory',
    selfEdit.status === 403, String(selfEdit.status));

  const buyerResets = await call(buyer.accessToken, 'POST', `/users/${madeAgent.body?.data?._id}/reset-password`,
    { newPassword: 'Tamkeen@2027' });
  check('a media buyer can reset a password for someone they manage',
    buyerResets.status === 200, String(buyerResets.status));

  // ---- 5. Campaign analytics ---------------------------------------------
  section('5 — campaign analytics');

  // Two campaigns with different fortunes, written straight in: these stand in
  // for real Meta deliveries, which carry meta.campaignName.
  const campaignA = `حملة الاختبار أ ${stamp}`;
  const campaignB = `حملة الاختبار ب ${stamp}`;
  const mkLead = (campaign, i, status) => ({
    fullName: `عميل ${campaign} ${i}`,
    phone: nextPhone(),
    branch: new mongoose.Types.ObjectId(String(ajman._id)),
    source: 'meta_facebook',
    status,
    courseRaw: 'إدارة المشاريع',
    firstContactedAt: status === 'new' ? null : new Date(),
    ...(status === 'enrolled' ? { enrolledAt: new Date(), dealValue: 4000 } : {}),
    meta: { network: 'meta', campaignName: campaign, adsetName: `${campaign} — مجموعة 1`, leadgenId: `test:${campaign}:${i}` },
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await Lead.insertMany([
    mkLead(campaignA, 1, 'enrolled'), mkLead(campaignA, 2, 'interested'),
    mkLead(campaignA, 3, 'new'), mkLead(campaignA, 4, 'not_interested'),
    mkLead(campaignB, 1, 'new'), mkLead(campaignB, 2, 'new'),
  ]);

  const camps = await call(buyer.accessToken, 'GET', '/dashboard/campaigns');
  check('GET /dashboard/campaigns answers the media buyer', camps.status === 200, String(camps.status));
  const rowA = (camps.body?.data?.campaigns ?? []).find((c) => c.campaign === campaignA);
  check('each campaign reports its own totals', rowA?.leads === 4, JSON.stringify(rowA));
  check('interested counts the interested and the enrolled', rowA?.interested === 2, String(rowA?.interested));
  check('not-interested is counted separately', rowA?.notInterested === 1, String(rowA?.notInterested));
  check('untouched counts the ones nobody called', rowA?.untouched === 1, String(rowA?.untouched));
  check('conversion is reported per campaign', rowA?.conversionRate === 25, String(rowA?.conversionRate));
  check('the period average is returned for comparison',
    typeof camps.body?.data?.average?.conversionRate === 'number', JSON.stringify(camps.body?.data?.average));

  const detail = await call(buyer.accessToken, 'GET', `/dashboard/campaign?campaign=${encodeURIComponent(campaignA)}`);
  check('GET /dashboard/campaign returns one campaign in full', detail.status === 200, String(detail.status));
  const d = detail.body?.data;
  check('the detail totals match the list row', d?.totals?.leads === 4, JSON.stringify(d?.totals));
  check('it breaks the campaign down by agent', Array.isArray(d?.byAgent), typeof d?.byAgent);
  check('it reports a daily shape', Array.isArray(d?.daily) && d.daily.length >= 1, JSON.stringify(d?.daily));
  check('it reports the ad sets inside the campaign', Array.isArray(d?.adSets), typeof d?.adSets);
  check('it compares the campaign with the others',
    typeof d?.comparison?.campaigns === 'number' && typeof d?.comparison?.vsAverage?.conversionRate === 'number',
    JSON.stringify(d?.comparison?.vsAverage));
  check('it ranks the campaign', d?.comparison?.rankByLeads >= 1, String(d?.comparison?.rankByLeads));

  const missing = await call(buyer.accessToken, 'GET', '/dashboard/campaign?campaign=لا-توجد-حملة-بهذا-الاسم');
  check('an unknown campaign is a clean 404', missing.status === 404, String(missing.status));

  const agentCamps = await call(agent.accessToken, 'GET', '/dashboard/campaigns');
  check('an agent cannot read campaign analytics', agentCamps.status === 403, String(agentCamps.status));

  const dubaiBuyer = await login('mariam.media@tamkeentraining.com');
  const dubaiCamps = await call(dubaiBuyer.accessToken, 'GET', '/dashboard/campaigns');
  check('the Dubai buyer does not see Ajman’s campaigns',
    !(dubaiCamps.body?.data?.campaigns ?? []).some((c) => c.campaign === campaignA),
    JSON.stringify((dubaiCamps.body?.data?.campaigns ?? []).map((c) => c.campaign)));

  // The course breakdown now groups by the name from the ad.
  const sources = await call(buyer.accessToken, 'GET', '/dashboard/sources');
  const course = (sources.body?.data?.byCourse ?? []).find((c) => c.name?.includes('إدارة المشاريع'));
  check('the dashboard groups leads by the course name from the ad',
    Boolean(course) && course.leads >= 1, JSON.stringify(sources.body?.data?.byCourse));

  // ---- A hand-entered ad lead counts as an ad lead ------------------------
  section('manual entry from an ad network');

  const manualCampaign = `حملة يدوية ${stamp}`;
  const manualFb = await call(leader.accessToken, 'POST', '/leads', {
    fullName: 'عميل فيسبوك يدوي',
    phone: nextPhone(),
    branch: ajman._id,
    source: 'meta_facebook',
    campaignName: manualCampaign,
  });
  check('a lead can be entered by hand with a Meta source', manualFb.status === 201,
    `${manualFb.status} ${JSON.stringify(manualFb.body?.error ?? '')}`);
  check('it is tagged with the Meta network so the reports see it',
    manualFb.body?.data?.meta?.network === 'meta', JSON.stringify(manualFb.body?.data?.meta));
  check('the campaign it names is kept',
    manualFb.body?.data?.meta?.campaignName === manualCampaign, manualFb.body?.data?.meta?.campaignName);

  const manualWalkIn = await call(leader.accessToken, 'POST', '/leads', {
    fullName: 'زيارة مباشرة', phone: nextPhone(), branch: ajman._id, source: 'walk_in',
    campaignName: 'should be ignored',
  });
  check('a walk-in is given no network', !manualWalkIn.body?.data?.meta?.network,
    JSON.stringify(manualWalkIn.body?.data?.meta));

  const manualInCampaigns = await call(buyer.accessToken, 'GET',
    `/dashboard/campaign?campaign=${encodeURIComponent(manualCampaign)}`);
  check('the hand-entered lead reaches campaign analytics',
    manualInCampaigns.status === 200 && manualInCampaigns.body?.data?.totals?.leads === 1,
    `${manualInCampaigns.status} ${JSON.stringify(manualInCampaigns.body?.data?.totals ?? '')}`);

  // ---- The push credential ------------------------------------------------
  section('the Firebase credential');

  const { pushStatus } = await import('../src/services/push.service.js');
  check('pushStatus reports whether push really works',
    typeof pushStatus().ready === 'boolean', JSON.stringify(pushStatus()));

  // A service account pasted into a deployment dashboard is usually base64,
  // because the raw JSON's quotes and escaped newlines do not survive a text
  // box. Both forms have to decode to the same credential.
  const fakeAccount = JSON.stringify({ type: 'service_account', project_id: 'probe' });
  const decode = (value) => {
    const trimmed = value.trim();
    return trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
  };
  check('a base64 credential decodes to the same JSON',
    decode(Buffer.from(fakeAccount).toString('base64')) === decode(fakeAccount));

  // ---- Nothing regressed --------------------------------------------------
  section('nothing else broke');

  for (const [name, path, token] of [
    ['overview', '/dashboard/overview', admin.accessToken],
    ['agents', '/dashboard/agents', leader.accessToken],
    ['team status', '/dashboard/team-status', leader.accessToken],
    ['sources', '/dashboard/sources', buyer.accessToken],
    ['branch comparison', '/dashboard/branches', admin.accessToken],
    ['lead list', '/leads?limit=5', leader.accessToken],
    ['pipeline counts', '/leads/stats/pipeline', leader.accessToken],
    ['my queue', '/leads/my/queue', agent.accessToken],
    ['users', '/users?limit=5', leader.accessToken],
    ['platform status', '/meta/status', buyer.accessToken],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(token, 'GET', path);
    check(`${name} still answers`, r.status === 200, `${path} -> ${r.status}`);
  }

  const exported = await fetch(`${API}/api/leads/export?format=csv`, {
    headers: { Authorization: `Bearer ${leader.accessToken}` },
  });
  check('the CSV export still works', exported.ok, String(exported.status));

  await mongoose.disconnect();

  console.log(`\n\x1b[1m${passed} passed, ${failures.length} failed\x1b[0m`);
  if (failures.length > 0) {
    console.log('\nFailures:');
    failures.forEach((f) => console.log(`  - ${f}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\nTest run failed:', err);
  process.exit(1);
});
