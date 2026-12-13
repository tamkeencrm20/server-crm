import User from '../models/User.js';
import Branch from '../models/Branch.js';
import Lead from '../models/Lead.js';
import Activity from '../models/Activity.js';
import Assignment from '../models/Assignment.js';
import DistributionCursor, { cursorKey } from '../models/DistributionCursor.js';
import {
  ROLES,
  ACTIVITY_TYPE,
  DISTRIBUTION_STRATEGY,
  TERMINAL_STATUSES,
  LEAD_STATUS,
  LEAD_RESPONSE_MINUTES,
  MAX_REASSIGNMENTS,
  INBOUND_AD_SOURCES,
} from '../config/constants.js';
import {
  notifyLeadAssigned,
  notifyLeadReassigned,
  notifyLeadUnhandled,
} from './notification.service.js';
import { escalationWatchers } from './audience.service.js';
import { isQuietHours, localTimeLabel } from '../utils/businessHours.js';
import { emitTo, room } from './realtime.js';
import logger from '../utils/logger.js';
// Midnight in Dubai, not in the process's own timezone. Railway runs in UTC,
// so the daily cap used to reset at 04:00 local — four hours into the working
// day, with the night's leads already counted against it.
import { startOfToday } from '../utils/day.js';

/**
 * Automatic lead distribution.
 *
 * The rules, straight from the spec:
 *   - only ACTIVE and AVAILABLE agents receive leads
 *   - distribution is scoped to the branch on the lead
 *   - nothing is distributed during the overnight pause
 *   - the same lead is never distributed twice
 *   - every decision, including every failure, is written to Assignment
 *
 * Fairness comes from an atomic cursor rather than an in-memory index, so two
 * leads arriving in the same millisecond cannot collide on the same agent even
 * with several server processes running.
 */


/**
 * Who may receive a lead for this branch right now.
 * @returns {Promise<{agents: Array}>}
 */
export async function findEligibleAgents(branchId) {
  if (!branchId) return { agents: [] };

  const agents = await User.find({
    role: ROLES.AGENT,
    branch: branchId,
    isActive: true,
    isAvailable: true,
  })
    .select('_id name email dailyLeadCap openLeadsCount lastAssignedAt')
    .sort({ _id: 1 }) // stable order, the cursor depends on it
    .lean();

  if (agents.length === 0) return { agents: [] };

  // Drop anyone who already hit their cap today.
  const capped = agents.filter((a) => a.dailyLeadCap > 0);
  let available = agents;

  if (capped.length > 0) {
    const todayCounts = await Assignment.aggregate([
      {
        $match: {
          assignedTo: { $in: capped.map((a) => a._id) },
          succeeded: true,
          createdAt: { $gte: startOfToday() },
        },
      },
      { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
    ]);
    const byAgent = new Map(todayCounts.map((r) => [String(r._id), r.n]));
    available = agents.filter(
      (a) => a.dailyLeadCap === 0 || (byAgent.get(String(a._id)) ?? 0) < a.dailyLeadCap,
    );
  }

  if (available.length === 0) return { agents: [] };

  return { agents: available };
}

/**
 * Pick the next agent using a strict rotation backed by an atomic counter.
 * @returns {Promise<{agent: object, key: string, seq: number, reason: string}>}
 */
async function pickRoundRobin(agents, branchId) {
  const key = cursorKey(branchId);

  const cursor = await DistributionCursor.findOneAndUpdate(
    { key },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );

  // seq is 1 after the first increment, so subtract to make the very first
  // lead land on agents[0].
  const index = (cursor.seq - 1) % agents.length;
  return {
    agent: agents[index],
    key,
    seq: cursor.seq,
    reason: `round_robin: seq ${cursor.seq} over ${agents.length} eligible agent(s), index ${index}`,
  };
}

/** Whoever currently holds the fewest open leads; ties broken by who waited longest. */
function pickLeastLoaded(agents) {
  const sorted = [...agents].sort((a, b) => {
    if (a.openLeadsCount !== b.openLeadsCount) return a.openLeadsCount - b.openLeadsCount;
    return new Date(a.lastAssignedAt ?? 0) - new Date(b.lastAssignedAt ?? 0);
  });
  return {
    agent: sorted[0],
    key: null,
    seq: null,
    reason: `least_loaded: ${sorted[0].openLeadsCount} open lead(s), fewest of ${agents.length}`,
  };
}

/** Write the audit row for a distribution attempt that produced nothing. */
async function recordFailure(lead, failureReason, extra = {}) {
  logger.warn(`Lead ${lead._id} not distributed: ${failureReason}`);
  await Assignment.create({
    lead: lead._id,
    branch: lead.branch?._id ?? lead.branch,
    strategy: extra.strategy ?? DISTRIBUTION_STRATEGY.ROUND_ROBIN,
    eligibleCount: 0,
    succeeded: false,
    failureReason,
  });
}

/**
 * Assign one lead automatically.
 *
 * Refuses to touch a lead that already has an owner, which is what makes this
 * safe to call from the Meta webhook (Meta retries deliveries) and from a
 * manual "distribute unassigned" sweep at the same time.
 *
 * @param {import('mongoose').Document} lead
 * @param {object} [options]
 * @param {boolean} [options.force] reassign even if already owned
 * @param {Date}    [options.now] the moment to judge working hours by; only a
 *   test passes this, so the overnight pause can be exercised at any hour
 * @returns {Promise<{assigned: boolean, agent?: object, reason: string}>}
 */
export async function assignLead(lead, { force = false, notify = true, now = new Date() } = {}) {
  if (lead.assignedTo && !force) {
    return { assigned: false, reason: 'Lead already has an owner' };
  }

  // Nobody is on shift overnight. Handing a lead to a sleeping agent starts
  // the response clock against them and leaves the customer waiting all the
  // same; it waits in the unassigned queue and goes out at 07:00 to someone
  // awake. `force` is how a leader distributes by hand anyway.
  if (!force && isQuietHours(now)) {
    await recordFailure(lead, `Distribution paused outside working hours (${localTimeLabel(now)})`);
    return { assigned: false, reason: 'Quiet hours' };
  }

  const branchId = lead.branch?._id ?? lead.branch;

  if (!branchId) {
    await recordFailure(lead, 'No branch resolved for this lead, left in the unassigned queue');
    return { assigned: false, reason: 'No branch on lead' };
  }

  const branch = await Branch.findById(branchId)
    .select('distributionStrategy isActive distributionPaused')
    .lean();
  if (!branch?.isActive) {
    await recordFailure(lead, 'Branch is inactive');
    return { assigned: false, reason: 'Branch inactive' };
  }

  // Paused by hand. The lead is still stored, still visible, still in the
  // unassigned queue — it simply is not pushed at anyone until the leader
  // turns the tap back on.
  if (branch.distributionPaused) {
    await recordFailure(lead, 'Distribution is paused for this branch');
    return { assigned: false, reason: 'Distribution paused' };
  }

  if (branch.distributionStrategy === DISTRIBUTION_STRATEGY.MANUAL) {
    await recordFailure(lead, 'Branch is set to manual distribution', {
      strategy: DISTRIBUTION_STRATEGY.MANUAL,
    });
    return { assigned: false, reason: 'Manual distribution' };
  }

  const { agents } = await findEligibleAgents(branchId);

  if (agents.length === 0) {
    await recordFailure(lead, 'No active and available agent in this branch', {
      strategy: branch.distributionStrategy,
    });
    return { assigned: false, reason: 'No eligible agents' };
  }

  const pick =
    branch.distributionStrategy === DISTRIBUTION_STRATEGY.LEAST_LOADED
      ? pickLeastLoaded(agents)
      : await pickRoundRobin(agents, branchId);

  const previousAssignee = lead.assignedTo ?? null;

  if (previousAssignee) lead.previousAssignees.push(previousAssignee);
  lead.assignedTo = pick.agent._id;
  lead.assignedAt = new Date();
  lead.lastActivityAt = new Date();
  await lead.save();

  await Promise.all([
    User.updateOne(
      { _id: pick.agent._id },
      { $inc: { openLeadsCount: 1, totalLeadsCount: 1 }, $set: { lastAssignedAt: new Date() } },
    ),
    previousAssignee
      ? User.updateOne({ _id: previousAssignee }, { $inc: { openLeadsCount: -1 } })
      : null,
    Assignment.create({
      lead: lead._id,
      branch: branchId,
      assignedTo: pick.agent._id,
      previousAssignee,
      assignedBy: null,
      strategy: branch.distributionStrategy,
      cursorKey: pick.key,
      cursorSeq: pick.seq,
      eligibleCount: agents.length,
      reason: pick.reason,
      succeeded: true,
    }),
    Activity.log({
      lead: lead._id,
      branch: branchId,
      type: ACTIVITY_TYPE.ASSIGNMENT,
      toUser: pick.agent._id,
      fromUser: previousAssignee,
      note: `Auto-assigned to ${pick.agent.name}`,
      isSystem: true,
    }),
    DistributionCursor.updateOne(
      { key: pick.key ?? cursorKey(branchId) },
      { $set: { lastAssignedTo: pick.agent._id, lastAssignedAt: new Date() } },
    ),
  ]);

  // A bulk import turns this off and sends one summary per agent instead of
  // one alert per row.
  if (notify) notifyLeadAssigned(pick.agent._id, lead);
  emitTo([room.branch(String(branchId)), room.admins()], 'lead:assigned', {
    leadId: String(lead._id),
    agentId: String(pick.agent._id),
    agentName: pick.agent.name,
  });

  logger.info(`Lead ${lead._id} -> ${pick.agent.name} (${pick.reason})`);
  return { assigned: true, agent: pick.agent, reason: pick.reason };
}

/**
 * Move a lead to a specific agent by hand (team leader / admin action).
 *
 * @param {import('mongoose').Document} lead
 * @param {string} agentId
 * @param {import('mongoose').Document} actor who is doing the reassignment
 */
export async function reassignLead(lead, agentId, actor) {
  const agent = await User.findOne({ _id: agentId, isActive: true }).select('_id name branch role');
  if (!agent) throw new Error('Target agent not found or inactive');

  const previousAssignee = lead.assignedTo ?? null;
  if (previousAssignee && String(previousAssignee) === String(agent._id)) {
    return { assigned: false, reason: 'Lead already belongs to this agent' };
  }

  if (previousAssignee) lead.previousAssignees.push(previousAssignee);
  lead.assignedTo = agent._id;
  lead.assignedAt = new Date();
  lead.lastActivityAt = new Date();
  await lead.save();

  const stillOpen = !TERMINAL_STATUSES.includes(lead.status);

  await Promise.all([
    User.updateOne(
      { _id: agent._id },
      {
        $inc: stillOpen ? { openLeadsCount: 1, totalLeadsCount: 1 } : { totalLeadsCount: 1 },
        $set: { lastAssignedAt: new Date() },
      },
    ),
    previousAssignee && stillOpen
      ? User.updateOne({ _id: previousAssignee }, { $inc: { openLeadsCount: -1 } })
      : null,
    Assignment.create({
      lead: lead._id,
      branch: lead.branch,
      assignedTo: agent._id,
      previousAssignee,
      assignedBy: actor._id,
      strategy: 'manual',
      eligibleCount: 1,
      reason: `Manually reassigned by ${actor.name}`,
      succeeded: true,
    }),
    Activity.log({
      lead: lead._id,
      branch: lead.branch,
      actor: actor._id,
      type: ACTIVITY_TYPE.ASSIGNMENT,
      fromUser: previousAssignee,
      toUser: agent._id,
      note: `Reassigned to ${agent.name} by ${actor.name}`,
    }),
  ]);

  notifyLeadAssigned(agent._id, lead);
  return { assigned: true, agent, reason: 'manual' };
}

/**
 * Sweep the unassigned queue, used after agents come back online and by the
 * scheduled job. Processes sequentially so the rotation order is preserved.
 *
 * @param {object} [filter] extra Lead filter, e.g. { branch }
 * @param {number} [limit]
 * @param {object} [options]
 * @param {Date} [options.now] the moment to judge working hours by; only a
 *   test passes this
 */
export async function distributeUnassigned(filter = {}, limit = 200, { now } = {}) {
  // A lead with no usable phone number, or one the testing tool invented,
  // stays in the queue on purpose: handing it to an agent gives them someone
  // they cannot call. The sweep runs every ten minutes, so without this the
  // flagged leads would be distributed within minutes of arriving.
  const leads = await Lead.find({
    assignedTo: null,
    isDuplicate: false,
    isTest: { $ne: true },
    dataIssue: null,
    ...filter,
  })
    .sort({ createdAt: 1 })
    .limit(limit);

  const results = { total: leads.length, assigned: 0, skipped: 0 };
  for (const lead of leads) {
    // Sequential on purpose: parallel calls would interleave the cursor.
    // eslint-disable-next-line no-await-in-loop
    const res = await assignLead(lead, now ? { now } : {});
    if (res.assigned) results.assigned += 1;
    else results.skipped += 1;
  }
  return results;
}

/**
 * Recompute openLeadsCount from scratch. The denormalised counter is what the
 * least-loaded strategy reads, so it gets a repair path.
 */
export async function recalculateAgentLoads() {
  const counts = await Lead.aggregate([
    { $match: { assignedTo: { $ne: null }, status: { $nin: TERMINAL_STATUSES } } },
    { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
  ]);

  const byAgent = new Map(counts.map((c) => [String(c._id), c.n]));
  const agents = await User.find({ role: ROLES.AGENT }).select('_id').lean();

  const ops = agents.map((a) => ({
    updateOne: {
      filter: { _id: a._id },
      update: { $set: { openLeadsCount: byAgent.get(String(a._id)) ?? 0 } },
    },
  }));

  if (ops.length > 0) await User.bulkWrite(ops);
  return { agentsUpdated: ops.length };
}

/**
 * Take back the leads nobody answered, and give them to someone who will.
 *
 * The rule the centre asked for: a lead whose status has not moved within
 * LEAD_RESPONSE_MINUTES of landing is late, and goes to another agent. The
 * point is the customer, not the discipline — someone who filled in a form on
 * Instagram is still deciding, and ten minutes is roughly how long that lasts.
 *
 * "Who will answer" is the agent who has received the fewest leads today,
 * counting the ones later taken away from them. Counting only what they still
 * hold would reward neglect: lose three leads to this very job and you become
 * the emptiest desk in the branch, so the next one comes to you too.
 *
 * After MAX_REASSIGNMENTS passes the lead stops circulating. Three agents
 * ignoring the same lead is no longer an agent problem, so it is parked in the
 * unassigned queue and the branch's leaders are told — a human decides what is
 * wrong with it.
 *
 * @param {object} [options]
 * @param {Date} [options.now] the moment to measure from; only a test passes
 *   this, so the rule can be exercised outside the branch's working hours
 * @returns {Promise<{late:number, moved:number, parked:number}>}
 */
export async function reassignLateLeads({ now = new Date() } = {}) {
  // Overnight nobody is late: the response clock cannot run while the pause
  // that stops distribution is in force, or the morning would open with every
  // lead from 01:00 onwards already overdue and shuffled at random.
  if (isQuietHours(now)) return { late: 0, moved: 0, parked: 0, paused: true };

  // A branch that has paused distribution has paused this too. Taking a lead
  // off an agent is the louder half of "distribution", and it is the half the
  // switch was asked for: an agent who rang the customer but had not yet moved
  // the status off "new" was losing the lead ten minutes in. One switch, both
  // directions — otherwise pausing stops the quiet half and leaves the one
  // that empties people's lists running every minute.
  const pausedBranches = await Branch.find({ distributionPaused: true }).select('_id').lean();
  const pausedIds = pausedBranches.map((b) => b._id);

  const cutoff = new Date(now.getTime() - LEAD_RESPONSE_MINUTES * 60000);

  const late = await Lead.find({
    ...(pausedIds.length > 0 ? { branch: { $nin: pausedIds } } : {}),
    status: LEAD_STATUS.NEW, // never moved off "new" — the status check itself
    assignedTo: { $ne: null },
    contactAttempts: 0, // and no call or WhatsApp logged either
    isDuplicate: false,
    isTest: { $ne: true },
    // Only leads that arrived on their own, from an advert. A spreadsheet row
    // is a backlog, not someone waiting by the phone: three thousand imported
    // numbers were all declared late ten minutes after upload and shuffled
    // through every agent into the unassigned pile, which helped nobody and
    // lost the owner trail for the lot.
    source: { $in: INBOUND_AD_SOURCES },
    assignedAt: { $ne: null, $lte: cutoff },
  })
    .select('fullName branch status assignedTo assignedAt previousAssignees')
    .limit(200);

  const out = { late: late.length, moved: 0, parked: 0 };

  for (const lead of late) {
    const passes = lead.previousAssignees?.length ?? 0;

    if (passes >= MAX_REASSIGNMENTS) {
      // eslint-disable-next-line no-await-in-loop
      await parkLead(lead);
      out.parked += 1;
      continue;
    }

    // eslint-disable-next-line no-await-in-loop
    const outcome = await handOverLateLead(lead);
    if (outcome === 'moved') out.moved += 1;
    if (outcome === 'parked') out.parked += 1;
  }

  if (out.moved > 0 || out.parked > 0) {
    logger.info(`Late leads: ${out.moved} reassigned, ${out.parked} parked (of ${out.late})`);
  }
  return out;
}

/**
 * Hand one late lead to the least-served agent in its branch.
 *
 * @returns {Promise<'moved'|'parked'|'none'>}
 */
async function handOverLateLead(lead) {
  const branchId = lead.branch?._id ?? lead.branch;
  const currentOwner = lead.assignedTo;

  const { agents } = await findEligibleAgents(branchId);

  // Never back to the agent who just sat on it, and never to anyone who has
  // already had their turn with this lead.
  const seen = new Set([String(currentOwner), ...(lead.previousAssignees ?? []).map(String)]);
  const candidates = agents.filter((a) => !seen.has(String(a._id)));

  if (candidates.length === 0) {
    // Everyone available has already had this lead, or nobody is on shift.
    // Either way there is no one left to pass it to, which is the same place
    // the cap leads to — so it goes back to the queue and the leaders hear
    // about it, instead of sitting with the last agent indefinitely.
    logger.warn(`Lead ${lead._id} is late and nobody else in the branch can take it; parking it`);
    await parkLead(lead);
    return 'parked';
  }

  const next = await leastServedToday(candidates);

  lead.previousAssignees.push(currentOwner);
  lead.assignedTo = next._id;
  lead.assignedAt = new Date();
  lead.lastActivityAt = new Date();
  await lead.save();

  await Promise.all([
    User.updateOne(
      { _id: next._id },
      { $inc: { openLeadsCount: 1, totalLeadsCount: 1 }, $set: { lastAssignedAt: new Date() } },
    ),
    User.updateOne({ _id: currentOwner }, { $inc: { openLeadsCount: -1 } }),
    Assignment.create({
      lead: lead._id,
      branch: branchId,
      assignedTo: next._id,
      previousAssignee: currentOwner,
      assignedBy: null,
      strategy: DISTRIBUTION_STRATEGY.LEAST_LOADED,
      eligibleCount: candidates.length,
      reason: `late_reassignment: no status change within ${LEAD_RESPONSE_MINUTES} minutes`,
      succeeded: true,
    }),
    Activity.log({
      lead: lead._id,
      branch: branchId,
      type: ACTIVITY_TYPE.ASSIGNMENT,
      fromUser: currentOwner,
      toUser: next._id,
      note: `Moved to ${next.name}: no status update within ${LEAD_RESPONSE_MINUTES} minutes`,
      isSystem: true,
    }),
  ]);

  notifyLeadReassigned({
    fromAgentId: currentOwner,
    toAgentId: next._id,
    lead,
    minutes: LEAD_RESPONSE_MINUTES,
  });

  emitTo([room.branch(String(branchId)), room.admins()], 'lead:assigned', {
    leadId: String(lead._id),
    agentId: String(next._id),
    agentName: next.name,
    reason: 'late',
  });

  return 'moved';
}

/**
 * Park a lead that has been round the team and come back untouched.
 *
 * It keeps its history — previousAssignees still names everyone who held it —
 * so the leader opening it sees three agents and no contact attempt, which is
 * the actual information they need.
 */
async function parkLead(lead) {
  const branchId = lead.branch?._id ?? lead.branch;
  const currentOwner = lead.assignedTo;

  lead.previousAssignees.push(currentOwner);
  lead.assignedTo = null;
  lead.assignedAt = null;
  lead.lastActivityAt = new Date();
  await lead.save();

  await Promise.all([
    User.updateOne({ _id: currentOwner }, { $inc: { openLeadsCount: -1 } }),
    Activity.log({
      lead: lead._id,
      branch: branchId,
      type: ACTIVITY_TYPE.ASSIGNMENT,
      fromUser: currentOwner,
      toUser: null,
      note: `Returned to the unassigned queue after ${MAX_REASSIGNMENTS} agents left it untouched`,
      isSystem: true,
    }),
  ]);

  const leaders = await escalationWatchers(lead);
  notifyLeadUnhandled(leaders, lead, MAX_REASSIGNMENTS);

  emitTo([room.branch(String(branchId)), room.admins()], 'lead:unassigned', {
    leadId: String(lead._id),
    reason: 'unhandled',
  });

  return true;
}

/**
 * The agent served least today, counting leads taken away from them.
 *
 * Assignment rows record what each agent was *given*, which is the fair
 * denominator; Lead.assignedTo only says what stuck.
 */
async function leastServedToday(candidates) {
  const counts = await Assignment.aggregate([
    {
      $match: {
        assignedTo: { $in: candidates.map((a) => a._id) },
        succeeded: true,
        createdAt: { $gte: startOfToday() },
      },
    },
    { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
  ]);

  const byAgent = new Map(counts.map((r) => [String(r._id), r.n]));

  return [...candidates].sort((a, b) => {
    const diff = (byAgent.get(String(a._id)) ?? 0) - (byAgent.get(String(b._id)) ?? 0);
    if (diff !== 0) return diff;
    // Tie: whoever has been waiting longest for a lead.
    return new Date(a.lastAssignedAt ?? 0) - new Date(b.lastAssignedAt ?? 0);
  })[0];
}
