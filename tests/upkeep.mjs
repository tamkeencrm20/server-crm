/**
 * Nightly housekeeping: the bell keeps working, only the archive is trimmed.
 *
 * The two rules under test are age and volume. Nothing here may depend on a
 * notification's type or on whether it was read — the moment trimming starts
 * making those distinctions it has become a behaviour change, which is the
 * one thing this must not be.
 *
 *   node tests/upkeep.mjs
 *
 * Needs a seeded database. Creates its own notifications and removes them.
 */
import mongoose from 'mongoose';

const MONGO = process.env.MONGO_URI ?? 'mongodb://127.0.0.1:27017/tamkeen_crm';
let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
};

await mongoose.connect(MONGO);
const { default: Notification } = await import('../src/models/Notification.js');
const { default: User } = await import('../src/models/User.js');
const { trimNotifications } = await import('../src/services/notification.service.js');
const { NOTIFICATION_KEEP_DAYS, NOTIFICATION_KEEP_PER_USER } = await import('../src/config/constants.js');

const DAY = 24 * 60 * 60 * 1000;
const [alice, bob] = await User.find({ isActive: true }).limit(2).select('_id name');
const tag = `upkeep-${Date.now()}`;

const make = (user, agoDays, n = 1, readAt = null) =>
  Notification.insertMany(
    Array.from({ length: n }, (_, i) => ({
      user,
      type: 'system',
      title: { ar: tag, en: tag },
      body: { ar: `${i}`, en: `${i}` },
      readAt,
      createdAt: new Date(Date.now() - agoDays * DAY - i * 1000),
      updatedAt: new Date(),
    })),
    { timestamps: false },
  );

const mine = (filter = {}) => Notification.countDocuments({ 'title.en': tag, ...filter });

console.log(`\x1b[1mKeeping ${NOTIFICATION_KEEP_DAYS} days, ${NOTIFICATION_KEEP_PER_USER} per person\x1b[0m`);

// Fresh and old, for one person, with the old half marked unread — the rule
// is age, so being unread must not save it.
await make(alice._id, 1, 5);
await make(alice._id, NOTIFICATION_KEEP_DAYS + 3, 7);
// Someone else's, fresh: must be untouched by another person's clear-out.
await make(bob._id, 2, 4);

let out = await trimNotifications();

check('a notification from yesterday is still there', (await mine({ user: alice._id })) === 5,
  `${await mine({ user: alice._id })} left`);
check('one past the keep-by is gone even though it was never read',
  (await mine({ user: alice._id, createdAt: { $lt: new Date(Date.now() - NOTIFICATION_KEEP_DAYS * DAY) } })) === 0);
check('the count of what went by age is reported', out.byAge >= 7, JSON.stringify(out));
check("another person's bell is untouched", (await mine({ user: bob._id })) === 4);

// Volume: one afternoon of a distribution storm, all of it recent.
await make(bob._id, 0, NOTIFICATION_KEEP_PER_USER + 60);
out = await trimNotifications();

const bobLeft = await Notification.countDocuments({ user: bob._id });
check(`a long list is capped at ${NOTIFICATION_KEEP_PER_USER}`, bobLeft === NOTIFICATION_KEEP_PER_USER,
  `${bobLeft} left`);
check('the newest are the ones kept',
  (await Notification.findOne({ user: bob._id }).sort({ createdAt: -1 }).select('createdAt').lean())
    .createdAt.getTime() > Date.now() - 2 * DAY);
check('a short list is left alone', (await mine({ user: alice._id })) === 5);

// Delivery itself: unchanged, and still writes a row.
const { notify } = await import('../src/services/notification.service.js');
const live = await notify({
  user: alice._id,
  type: 'system',
  title: { ar: tag, en: tag },
  body: { ar: 'حي', en: 'live' },
});
check('sending a notification still stores and returns it', Boolean(live?._id));
check('and a fresh one survives the next trim',
  (await trimNotifications(), Boolean(await Notification.findById(live._id))));

// And the leak that made the backlog: a bulk import silenced the agent's
// notification but not the managers', so every row still wrote one bell item
// for every leader, media buyer and admin in the branch.
const { intakeLead } = await import('../src/services/lead.service.js');
const { default: Lead } = await import('../src/models/Lead.js');
const { default: Branch } = await import('../src/models/Branch.js');
const { leadWatchers } = await import('../src/services/audience.service.js');

const branch = await Branch.findOne({ isActive: true }).select('_id');
const watchers = await leadWatchers({ branch: branch._id });
const phone = () => `+9715${Math.floor(1e8 + Math.random() * 9e8)}`;
// One fixed boundary, not a sliding window: recomputing it per call makes
// the counts drift and the comparison meaningless.
const since = new Date();
const bells = (ids) => Notification.countDocuments({ user: { $in: ids }, createdAt: { $gte: since } });

console.log(`\n\x1b[1mOne imported row against ${watchers.length} watcher(s)\x1b[0m`);

const before = await bells(watchers);
const { lead: quiet } = await intakeLead(
  { fullName: `${tag} import`, phone: phone(), branch: branch._id, source: 'import' },
  { autoAssign: false, notify: false },
);
await new Promise((r) => setTimeout(r, 600)); // the watcher copy is fire-and-forget
check('an imported row notifies nobody', (await bells(watchers)) === before,
  `${(await bells(watchers)) - before} bell item(s) written`);

const { lead: loud } = await intakeLead(
  { fullName: `${tag} meta`, phone: phone(), branch: branch._id, source: 'meta_facebook' },
  { autoAssign: false, notify: true },
);
await new Promise((r) => setTimeout(r, 600));
check('a lead arriving on its own still tells the branch', (await bells(watchers)) > before,
  'the managers heard nothing');

await Lead.deleteMany({ _id: { $in: [quiet._id, loud._id] } });
await Notification.deleteMany({ lead: { $in: [quiet._id, loud._id] } });

// The other half of the job: a field the model no longer declares has to be
// unset through the driver. Through the model, Mongoose strips the path and
// the write turns into a timestamp bump that reports success and changes
// nothing — nightly, for ever.
const { jobs } = await import('../src/jobs/index.js');
const { default: Assignment } = await import('../src/models/Assignment.js');
const carrying = () => Assignment.collection.countDocuments({ eligibleAgents: { $exists: true } });

console.log(`\n\x1b[1mOld assignment rows\x1b[0m`);

await Assignment.collection.insertOne({
  lead: new mongoose.Types.ObjectId(),
  branch: branch._id,
  assignedTo: alice._id,
  strategy: 'round_robin',
  eligibleAgents: [alice._id, bob._id],
  eligibleCount: 2,
  succeeded: true,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const had = await carrying();
const first = await jobs.nightlyUpkeep();
check('the stored list of eligible agents is really removed', (await carrying()) === 0,
  `${await carrying()} row(s) still carry it`);
check('and the count it reports is the number it changed', first.assignmentsSlimmed === had,
  `${first.assignmentsSlimmed} vs ${had}`);
check('a second night finds nothing to do', (await jobs.nightlyUpkeep()).assignmentsSlimmed === 0);
check('the count that reports are drawn from survives',
  Boolean((await Assignment.collection.findOne({ assignedTo: alice._id }))?.eligibleCount !== undefined));

await Assignment.collection.deleteMany({ strategy: 'round_robin', 'lead': { $exists: true }, eligibleCount: 2, assignedTo: alice._id });

await Notification.deleteMany({ 'title.en': tag });
console.log(`\n${passed} passed, ${failures.length} failed`);
await mongoose.disconnect();
process.exit(failures.length === 0 ? 0 : 1);
