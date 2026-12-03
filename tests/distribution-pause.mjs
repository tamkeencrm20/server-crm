/**
 * The distribution pause, in both directions.
 *
 * Pausing a branch has to stop leads being taken OFF agents, not only stop new
 * ones being handed out. The incident this guards: three thousand imported
 * numbers were distributed, and ten minutes later the late-lead sweep declared
 * every one of them neglected — agents who had rung the customer but had not
 * yet moved the status off "new" watched their lists empty.
 *
 *   node tests/distribution-pause.mjs
 *
 * Needs a seeded database with two active agents in one branch, and nothing
 * else running against it. Creates its own leads and deletes them afterwards.
 */
import mongoose from 'mongoose';

const MONGO = process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm';
let passed = 0; const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
};

await mongoose.connect(MONGO);
const { default: Lead } = await import('../src/models/Lead.js');
const { default: Branch } = await import('../src/models/Branch.js');
const { default: User } = await import('../src/models/User.js');
const { reassignLateLeads } = await import('../src/services/distribution.service.js');
const { LEAD_RESPONSE_MINUTES } = await import('../src/config/constants.js');

const branch = await Branch.findOne({ isActive: true });
const agents = await User.find({ role: 'agent', branch: branch._id, isActive: true }).select('_id name');
console.log(`branch ${branch.name} — ${agents.length} active agents`);
if (agents.length < 2) { console.log('need two agents in one branch'); process.exit(1); }

const DAY = new Date('2026-12-03T10:00:00Z'); // 14:00 Dubai, well inside working hours
const lateAt = new Date(DAY.getTime() - (LEAD_RESPONSE_MINUTES + 5) * 60000);
const owner = agents[0]._id;
const tag = `pause-sweep-${Date.now()}`;

const make = (source) => Lead.create({
  fullName: `${tag} ${source}`, phone: `+9715${Math.floor(1e8 + Math.random() * 9e8)}`,
  branch: branch._id, source, status: 'new', contactAttempts: 0,
  assignedTo: owner, assignedAt: lateAt,
});

const ownerOf = async (id) => String((await Lead.findById(id).select('assignedTo').lean()).assignedTo ?? '');

// 1 — the imported backlog must never be taken away, paused or not.
const imported = await make('import');
await Branch.updateOne({ _id: branch._id }, { $set: { distributionPaused: false } });
await reassignLateLeads({ now: DAY });
check('an imported lead stays with its agent while the branch runs',
  (await ownerOf(imported._id)) === String(owner));

// 2 — an advert lead with the branch running must move: the rule still works.
const running = await make('meta_facebook');
await reassignLateLeads({ now: DAY });
check('a late Meta lead moves on while the branch runs',
  (await ownerOf(running._id)) !== String(owner), await ownerOf(running._id));

// 3 — the same kind of lead, branch paused: must stay put.
await Branch.updateOne({ _id: branch._id }, { $set: { distributionPaused: true } });
const paused = await make('meta_facebook');
const out = await reassignLateLeads({ now: DAY });
check('a late Meta lead stays put while the branch is paused',
  (await ownerOf(paused._id)) === String(owner), await ownerOf(paused._id));
check('the sweep reports nothing late in a paused branch', out.late === 0, JSON.stringify(out));

// 4 — lifting the pause lets it move again.
await Branch.updateOne({ _id: branch._id }, { $set: { distributionPaused: false } });
await reassignLateLeads({ now: DAY });
check('lifting the pause lets the sweep move it',
  (await ownerOf(paused._id)) !== String(owner), await ownerOf(paused._id));

await Lead.deleteMany({ fullName: new RegExp(`^${tag}`) });
await Branch.updateOne({ _id: branch._id }, { $set: { distributionPaused: false } });
console.log(`\n${passed} passed, ${failures.length} failed`);
await mongoose.disconnect();
process.exit(failures.length === 0 ? 0 : 1);
