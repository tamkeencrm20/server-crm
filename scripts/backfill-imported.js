/**
 * Move spreadsheet uploads from before December 2026 into the imported list.
 *
 *   node scripts/backfill-imported.js            # count, change nothing
 *   node scripts/backfill-imported.js --apply    # write
 *   node scripts/backfill-imported.js --apply --only-new
 *
 * `isCold` is newer than the records it describes. A lead written before it
 * existed has no such field, and a query for "not cold" matches a missing
 * field — so every sheet uploaded before the change stayed in the main list,
 * which is where it had always been. Nothing is wrong with those records;
 * they simply predate the question being asked.
 *
 * Run once, after deploying. It is safe to run again: a record already
 * carrying the flag is not matched a second time.
 */
import mongoose from 'mongoose';
import env from '../src/config/env.js';
import Lead from '../src/models/Lead.js';
import logger from '../src/utils/logger.js';
import { LEAD_SOURCE, LEAD_STATUS } from '../src/config/constants.js';

const apply = process.argv.includes('--apply');
const onlyNew = process.argv.includes('--only-new');

/*
  Someone who has shown interest is not cold, whatever list they arrived on.

  That is the rule the CRM applies from now on — interest moves a record into
  the live pipeline — so applying it backwards keeps the two consistent.
  Without it this would take leads an agent is actively closing and file them
  away with the cold ones.
*/
const LIVE = [LEAD_STATUS.INTERESTED, LEAD_STATUS.ENROLLED];

/*
  Nobody has rung them — and the status alone does not say that.

  An agent who calls someone and logs the call does not always move the
  status off "new": logging a contact bumps the attempt count and stamps
  firstContactedAt, and leaves the status where it was. Filing those away
  would take conversations an agent has already started and hide them,
  which is the opposite of what the split is for.

  So "untouched" means all three: still new, never attempted, never
  contacted.
*/
const UNTOUCHED = {
  status: LEAD_STATUS.NEW,
  contactAttempts: { $in: [0, null] },
  firstContactedAt: { $in: [null, undefined] },
};

async function main() {
  await mongoose.connect(env.MONGO_URI);

  const filter = {
    source: LEAD_SOURCE.IMPORT,
    // Only records that predate the field. One already marked either way has
    // been decided, by this script or by a person, and is left alone.
    isCold: { $exists: false },
    ...(onlyNew ? UNTOUCHED : { status: { $nin: LIVE } }),
  };

  const [total, matched, breakdown] = await Promise.all([
    Lead.countDocuments({ source: LEAD_SOURCE.IMPORT }),
    Lead.countDocuments(filter),
    Lead.aggregate([
      { $match: { source: LEAD_SOURCE.IMPORT, isCold: { $exists: false } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
      { $sort: { n: -1 } },
    ]),
  ]);

  logger.info(`Leads whose source is "import": ${total}`);
  logger.info('Of those, written before the flag existed, by status:');
  breakdown.forEach((r) => logger.info(`   ${String(r._id).padEnd(16)} ${r.n}`));
  logger.info(`Would move into the imported list: ${matched}`);
  logger.info(
    onlyNew
      ? 'Rule: nobody has rung them — still new, no attempt, never contacted. Everything else stays in the live list for sales to carry on with.'
      : `Rule: everything except ${LIVE.join(' and ')}, which stay in the live list.`,
  );

  // Worth seeing before deciding: how many are "new" yet have already been
  // called. Those stay put under --only-new, and would have moved without it.
  const calledButStillNew = await Lead.countDocuments({
    source: LEAD_SOURCE.IMPORT,
    isCold: { $exists: false },
    status: LEAD_STATUS.NEW,
    $or: [{ contactAttempts: { $gt: 0 } }, { firstContactedAt: { $ne: null } }],
  });
  logger.info(`Still "new" but already rung, so left alone: ${calledButStillNew}`);

  if (!apply) {
    logger.info('Dry run — nothing was written. Pass --apply to make the change.');
  } else {
    const res = await Lead.updateMany(filter, { $set: { isCold: true } });
    logger.info(`Updated ${res.modifiedCount} leads.`);
    const left = await Lead.countDocuments({ source: LEAD_SOURCE.IMPORT, isCold: { $exists: false } });
    logger.info(`Imported leads still without the flag: ${left} (they have shown interest and stay live)`);
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  logger.error('Backfill failed', err);
  process.exit(1);
});
