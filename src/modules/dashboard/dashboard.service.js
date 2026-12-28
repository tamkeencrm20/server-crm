import dayjs from 'dayjs';
import { startOfDay, endOfDay, startOfToday, APP_TIMEZONE } from '../../utils/day.js';
import mongoose from 'mongoose';
import Lead from '../../models/Lead.js';
import User from '../../models/User.js';
import {
  DEFAULT_TIMEZONE,
  INBOUND_AD_SOURCES,
  INTERESTED_STATUSES,
  LEAD_RESPONSE_MINUTES,
  LEAD_STATUS,
  LEAD_STATUS_VALUES,
  LOST_STATUSES,
  ROLES,
  TERMINAL_STATUSES,
  WON_STATUSES,
} from '../../config/constants.js';

/*
  Minutes from a lead arriving to the first contact attempt — or null when
  that is not a meaningful number.

  A past customer uploaded from the centre's own records carries the date
  they were actually first rung, which is usually months before the row was
  created here. Subtracting the two gives a large negative, and an average
  that swallows a few of those stops meaning anything: one historical upload
  of three thousand names could drag a branch's "average response" below
  zero. Excluded rather than clamped to zero, because the centre never
  responded in no time at all — it responded before the record existed, and
  the honest answer is that there is no response time to report.
*/
const RESPONSE_MINUTES = {
  $let: {
    vars: {
      m: { $divide: [{ $subtract: ['$firstContactedAt', '$createdAt'] }, 60000] },
    },
    in: { $cond: [{ $lt: ['$$m', 0] }, null, '$$m'] },
  },
};

/**
 * Every KPI the management dashboard shows. All of them take the same
 * `scope` object — the caller builds it from the signed-in user's role, so a
 * team leader physically cannot aggregate another branch.
 */

/**
 * Normalise a date range, defaulting to the last 30 days.
 *
 * Both ends are snapped in the centre's timezone, not the server's. Railway
 * runs in UTC, so snapping locally put the boundary at 04:00 Dubai and a
 * range chosen as "today" began four hours late.
 */
export function resolveRange({ from, to } = {}) {
  const end = to ? endOfDay(to) : endOfDay();
  const start = from ? startOfDay(from) : startOfDay(dayjs(end).subtract(29, 'day').toDate());
  return { start, end, days: dayjs(end).diff(dayjs(start), 'day') + 1 };
}

/**
 * The live pipeline only.
 *
 * Imported lists are excluded from every headline figure. Mixing them in
 * made the dashboard describe something nobody runs: a response rate that
 * collapsed the day a spreadsheet landed, because five thousand rows nobody
 * intended to ring that hour counted as leads gone unanswered. The sales
 * team is measured on the enquiries the centre is paying to generate, and
 * the imported pile is reported beside them rather than inside them.
 */
const livePipeline = (scope) => ({
  ...scope,
  isDuplicate: false,
  isCold: { $ne: true },
  /*
    Test deliveries are not business.

    Meta and TikTok both send them while an integration is being set up, and
    they were counted in every headline here while the lead list hid them —
    so the dashboard read 53 new leads and the page it opened showed 45,
    with nothing to explain the eight. They inflated the volume and dragged
    the response rate down, because nobody rings a test.
  */
  isTest: { $ne: true },
});

const rangeMatch = (scope, start, end) => ({
  ...livePipeline(scope),
  createdAt: { $gte: start, $lte: end },
});

/**
 * "Somebody called this person" and its opposite.
 *
 * Written with $ifNull rather than a bare comparison because a *missing*
 * field is not null to the aggregation framework: `{$ne: ['$x', null]}` is
 * true for a document that has no `x` at all. A lead that was never touched
 * has no firstContactedAt, so the naive version counted every untouched lead
 * as contacted — quietly, and in the direction that flatters the branch.
 */
const CONTACTED = { $ne: [{ $ifNull: ['$firstContactedAt', null] }, null] };

/**
 * Turn grouped day buckets into one point per day across the whole range.
 *
 * Mongo returns only the days that had something. Charting those directly
 * draws a line that skips quiet days, so a week with one busy Monday looks
 * like steady work rather than one busy Monday.
 */
function fillDays(rows, start, end) {
  const byDate = new Map(rows.map((r) => [r._id, r]));
  const out = [];
  for (let d = dayjs(start); !d.isAfter(dayjs(end), 'day'); d = d.add(1, 'day')) {
    const key = d.format('YYYY-MM-DD');
    const hit = byDate.get(key);
    out.push({ date: key, leads: hit?.leads ?? 0, enrolled: hit?.enrolled ?? 0 });
  }
  return out;
}

/**
 * Translate a lead scope into the matching filter for the User collection.
 *
 * A lead scope speaks of a lead's branch; the same restriction on a person
 * is their own branch. Without this a team leader could open any agent's
 * page by guessing an id — the leaderboard they are allowed to see widened
 * one person at a time.
 */
function agentScope(scope) {
  return scope?.branch ? { branch: scope.branch } : {};
}
const NOT_CONTACTED = { $eq: [{ $ifNull: ['$firstContactedAt', null] }, null] };

/** A percentage, rounded to one place, guarding the division by zero. */
const pct = (numerator, denominator) => ({
  $cond: [
    { $gt: [denominator, 0] },
    { $round: [{ $multiply: [{ $divide: [numerator, denominator] }, 100] }, 1] },
    0,
  ],
});

/**
 * Headline numbers: volume, response speed, conversion, revenue.
 * @param {object} scope Lead filter narrowing to what the caller may see
 */
export async function getOverview(scope, range) {
  const { start, end } = range;
  const match = rangeMatch(scope, start, end);

  const [totals, responseStats, revenue, todayCount, unassigned, overdue, imported, promoted] =
    await Promise.all([
      Lead.aggregate([{ $match: match }, { $group: { _id: '$status', n: { $sum: 1 } } }]),

      // Response time is only meaningful for leads someone actually called.
      Lead.aggregate([
        { $match: { ...match, firstContactedAt: { $ne: null } } },
        {
          $project: {
            minutes: RESPONSE_MINUTES,
          },
        },
        {
          $group: {
            _id: null,
            avgMinutes: { $avg: '$minutes' },
            contacted: { $sum: 1 },
            withinOneHour: { $sum: { $cond: [{ $lte: ['$minutes', 60] }, 1, 0] } },
          },
        },
      ]),

      Lead.aggregate([
        { $match: { ...livePipeline(scope), status: { $in: WON_STATUSES }, enrolledAt: { $gte: start, $lte: end } } },
        { $group: { _id: null, total: { $sum: { $ifNull: ['$dealValue', 0] } }, enrolments: { $sum: 1 } } },
      ]),

      // "Today" is a day in Dubai, not wherever the process happens to run.
      Lead.countDocuments({ ...livePipeline(scope), createdAt: { $gte: startOfToday() } }),
      Lead.countDocuments({ ...livePipeline(scope), assignedTo: null }),
      Lead.countDocuments({
        ...livePipeline(scope),
        status: { $nin: TERMINAL_STATUSES },
        nextFollowUpAt: { $ne: null, $lte: new Date() },
      }),

      // Reported beside the pipeline, never inside it: how big the imported
      // pile is, and how much of it has turned into real interest. Without
      // the second number there is no way to tell whether working those lists
      // is paying for the time it takes.
      Lead.countDocuments({ ...scope, isDuplicate: false, isCold: true }),
      Lead.countDocuments({
        ...scope,
        isDuplicate: false,
        promotedFromColdAt: { $ne: null, $gte: start, $lte: end },
      }),
    ]);

  const byStatus = Object.fromEntries(LEAD_STATUS_VALUES.map((s) => [s, 0]));
  let total = 0;
  totals.forEach((row) => {
    byStatus[row._id] = row.n;
    total += row.n;
  });

  const enrolled = byStatus[LEAD_STATUS.ENROLLED] ?? 0;
  const r = responseStats[0] ?? { avgMinutes: null, contacted: 0, withinOneHour: 0 };

  return {
    totalLeads: total,
    leadsToday: todayCount,
    byStatus,
    unassigned,
    overdueFollowUps: overdue,

    /*
      Beside the pipeline, not inside it. `imported` is how many uploaded
      records are still waiting; `promoted` is how many of them showed
      interest inside the chosen range and joined the live list. The second
      is the one that answers whether working those lists is worth the time.
    */
    imported,
    promotedFromImported: promoted,

    contacted: r.contacted,
    // Share of leads that received a first contact at all.
    responseRate: total > 0 ? +((r.contacted / total) * 100).toFixed(1) : 0,
    avgResponseMinutes: r.avgMinutes != null ? Math.round(r.avgMinutes) : null,
    respondedWithinOneHourRate: r.contacted > 0 ? +((r.withinOneHour / r.contacted) * 100).toFixed(1) : 0,

    enrolled,
    // No conversion-rate headline. Over a month of mixed campaigns it is one
    // number that moves for a dozen unrelated reasons, and the centre asked
    // for it to make way for figures a manager can act on the same day —
    // those live in getAgentWorkload(). Per-campaign and per-agent conversion
    // is still reported, where the denominator means something.
    revenue: revenue[0]?.total ?? 0,
    enrolmentsInRange: revenue[0]?.enrolments ?? 0,
  };
}

/** Daily lead volume, for the trend chart. */
export async function getDailyTrend(scope, range) {
  const rows = await Lead.aggregate([
    { $match: rangeMatch(scope, range.start, range.end) },
    {
      $group: {
        // Bucketed in the centre's timezone, like every other chart here.
        // Without it this one alone split the day at 04:00 Dubai, so the
        // same leads landed on different bars in different charts.
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: DEFAULT_TIMEZONE } },
        leads: { $sum: 1 },
        enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Fill the gaps so the chart has one point per day.
  //
  // Walked in the centre's timezone, because that is how the buckets above
  // are keyed. Walking it in the server's own timezone instead produced a
  // leading day that did not exist: range.start is 20:00 UTC, which formats
  // as the previous date and shifted every label by one.
  const byDate = new Map(rows.map((r) => [r._id, r]));
  const out = [];
  const last = dayjs(range.end).tz(APP_TIMEZONE);
  for (let d = dayjs(range.start).tz(APP_TIMEZONE); !d.isAfter(last, 'day'); d = d.add(1, 'day')) {
    const key = d.format('YYYY-MM-DD');
    const hit = byDate.get(key);
    out.push({ date: key, leads: hit?.leads ?? 0, enrolled: hit?.enrolled ?? 0 });
  }
  return out;
}

/** Leaderboard of sales agents. */
export async function getAgentPerformance(scope, range, limit = 20) {
  const rows = await Lead.aggregate([
    { $match: { ...rangeMatch(scope, range.start, range.end), assignedTo: { $ne: null } } },
    {
      $group: {
        _id: '$assignedTo',
        leads: { $sum: 1 },
        enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
        revenue: {
          $sum: {
            $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, { $ifNull: ['$dealValue', 0] }, 0],
          },
        },
        avgResponseMinutes: {
          $avg: {
            $cond: [
              CONTACTED,
              RESPONSE_MINUTES,
              null,
            ],
          },
        },
      },
    },
    { $sort: { enrolled: -1, leads: -1 } },
    { $limit: limit },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'agent' } },
    { $unwind: '$agent' },
    { $lookup: { from: 'branches', localField: 'agent.branch', foreignField: '_id', as: 'branch' } },
    { $unwind: { path: '$branch', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        agentId: '$_id',
        name: '$agent.name',
        email: '$agent.email',
        isAvailable: '$agent.isAvailable',
        branch: { _id: '$branch._id', name: '$branch.name', code: '$branch.code' },
        leads: 1,
        contacted: 1,
        enrolled: 1,
        revenue: 1,
        avgResponseMinutes: { $round: [{ $ifNull: ['$avgResponseMinutes', 0] }, 0] },
        conversionRate: {
          $cond: [{ $gt: ['$leads', 0] }, { $round: [{ $multiply: [{ $divide: ['$enrolled', '$leads'] }, 100] }, 1] }, 0],
        },
      },
    },
  ]);

  return rows;
}

/** Same shape, grouped by branch. */
export async function getBranchPerformance(scope, range) {
  return Lead.aggregate([
    { $match: { ...rangeMatch(scope, range.start, range.end), branch: { $ne: null } } },
    {
      $group: {
        _id: '$branch',
        leads: { $sum: 1 },
        enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
        revenue: {
          $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, { $ifNull: ['$dealValue', 0] }, 0] },
        },
      },
    },
    { $lookup: { from: 'branches', localField: '_id', foreignField: '_id', as: 'branch' } },
    { $unwind: '$branch' },
    {
      $project: {
        _id: 0,
        branchId: '$_id',
        code: '$branch.code',
        name: '$branch.name',
        leads: 1,
        contacted: 1,
        enrolled: 1,
        revenue: 1,
        conversionRate: {
          $cond: [{ $gt: ['$leads', 0] }, { $round: [{ $multiply: [{ $divide: ['$enrolled', '$leads'] }, 100] }, 1] }, 0],
        },
      },
    },
    { $sort: { enrolled: -1 } },
  ]);
}

/** Which campaigns and courses are actually producing enrolments. */
export async function getSourceBreakdown(scope, range) {
  const [bySource, byCourse, byCampaign, byPlatform, byIntake] = await Promise.all([
    Lead.aggregate([
      { $match: rangeMatch(scope, range.start, range.end) },
      {
        $group: {
          _id: '$source',
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        },
      },
      { $sort: { leads: -1 } },
    ]),

    // Grouped by the course name the ad asked for, trimmed and case-folded so
    // "Digital Marketing" and "digital marketing " from two ad sets are one
    // line. There is no catalogue to join against on purpose: see Lead.courseRaw.
    Lead.aggregate([
      {
        $match: {
          ...rangeMatch(scope, range.start, range.end),
          courseRaw: { $nin: [null, ''] },
        },
      },
      {
        $group: {
          _id: { $toLower: { $trim: { input: '$courseRaw' } } },
          // Keep one real spelling to display, rather than the folded key.
          name: { $first: '$courseRaw' },
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        },
      },
      { $sort: { leads: -1 } },
      { $limit: 10 },
      { $project: { _id: 0, key: '$_id', name: 1, leads: 1, enrolled: 1 } },
    ]),

    Lead.aggregate([
      { $match: { ...rangeMatch(scope, range.start, range.end), 'meta.campaignName': { $ne: null } } },
      {
        $group: {
          // Campaign names repeat across networks, so the network is part of
          // the key — otherwise a TikTok and a Meta campaign sharing a name
          // would be reported as one line.
          _id: { campaign: '$meta.campaignName', network: '$meta.network' },
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          revenue: { $sum: { $ifNull: ['$dealValue', 0] } },
        },
      },
      { $sort: { leads: -1 } },
      { $limit: 12 },
      {
        $project: {
          _id: '$_id.campaign',
          network: '$_id.network',
          leads: 1,
          enrolled: 1,
          revenue: 1,
        },
      },
    ]),

    // Network-level totals: the media buyer's headline question is which of the
    // three platforms is actually converting, not just delivering volume.
    Lead.aggregate([
      { $match: { ...rangeMatch(scope, range.start, range.end), 'meta.network': { $ne: null } } },
      {
        $group: {
          _id: '$meta.network',
          leads: { $sum: 1 },
          contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          revenue: { $sum: { $ifNull: ['$dealValue', 0] } },
        },
      },
      { $sort: { leads: -1 } },
      {
        $addFields: {
          conversionRate: {
            $cond: [{ $gt: ['$leads', 0] }, { $round: [{ $multiply: [{ $divide: ['$enrolled', '$leads'] }, 100] }, 1] }, 0],
          },
        },
      },
    ]),
    /*
      How an advert's leads reached the system: delivered by the platform, or
      typed and uploaded by the team.

      Both are real leads from the same advert, and both carry the same
      `source`, so a single "Facebook: 60" hides the question the media buyer
      is actually asking — whether the integration is bringing the leads in,
      or whether somebody is exporting them from Ads Manager every morning and
      pasting them into a spreadsheet because it is not.

      A lead the platform delivered carries the platform's own lead id. Nothing
      else writes one: not the import, not the manual form. That id is the
      distinction, rather than the source or who created the record, because a
      spreadsheet row can be marked "from Facebook" by whoever uploads it, and
      usually is.
    */
    Lead.aggregate([
      {
        $match: {
          ...rangeMatch(scope, range.start, range.end),
          source: { $in: INBOUND_AD_SOURCES },
        },
      },
      {
        $group: {
          _id: '$source',
          leads: { $sum: 1 },
          direct: {
            $sum: { $cond: [{ $ifNull: ['$meta.leadgenId', false] }, 1, 0] },
          },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          directEnrolled: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ifNull: ['$meta.leadgenId', false] },
                    { $eq: ['$status', LEAD_STATUS.ENROLLED] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
      {
        $project: {
          _id: 0,
          source: '$_id',
          leads: 1,
          enrolled: 1,
          direct: 1,
          directEnrolled: 1,
          // Named for what it is: put in by a person, from the same advert.
          manual: { $subtract: ['$leads', '$direct'] },
          manualEnrolled: { $subtract: ['$enrolled', '$directEnrolled'] },
        },
      },
      { $sort: { leads: -1 } },
    ]),
  ]);

  return { bySource, byCourse, byCampaign, byPlatform, byIntake };
}

/** Live team state for the "who is on shift" strip. */
export async function getTeamStatus(branchFilter) {
  const agents = await User.find({ role: ROLES.AGENT, isActive: true, ...branchFilter })
    .select('name isAvailable openLeadsCount lastAssignedAt branch')
    .populate('branch', 'code name')
    .sort({ openLeadsCount: -1 })
    .lean();

  return {
    total: agents.length,
    available: agents.filter((a) => a.isAvailable).length,
    agents,
  };
}

/**
 * The manager's working view of the sales team.
 *
 * Deliberately not the leaderboard above. `getAgentPerformance` answers "who
 * is selling", which is a question about the past month; this answers "who is
 * behind right now", which is the question a manager actually opens the
 * dashboard to ask. The numbers are counts of work left undone, so a high
 * figure here is a problem to act on today, not a ranking.
 *
 * Every count is restricted to `scope`, so a team leader sees their own branch
 * and nobody else's — the filter comes from the signed-in user, never from the
 * request.
 *
 * @param {object} scope   Lead filter from the caller's role
 * @param {object} range   resolveRange() output
 * @param {object} [opts]
 * @param {string} [opts.agentId] narrow to one agent
 */
export async function getAgentWorkload(scope, range, { agentId } = {}) {
  const now = new Date();
  const lateCutoff = new Date(now.getTime() - LEAD_RESPONSE_MINUTES * 60000);

  const match = {
    ...rangeMatch(scope, range.start, range.end),
    assignedTo: agentId ? new mongoose.Types.ObjectId(String(agentId)) : { $ne: null },
  };

  const rows = await Lead.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$assignedTo',
        assigned: { $sum: 1 },

        // Still open, and nobody has called: the only group where the centre
        // is losing money by doing nothing.
        unanswered: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $not: [{ $in: ['$status', TERMINAL_STATUSES] }] },
                  NOT_CONTACTED,
                  { $eq: ['$contactAttempts', 0] },
                ],
              },
              1,
              0,
            ],
          },
        },

        // Sitting on "new" past the response deadline — the same condition the
        // reassignment job uses, so the manager sees what the automation sees.
        late: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$status', LEAD_STATUS.NEW] },
                  { $eq: ['$contactAttempts', 0] },
                  { $ne: ['$assignedAt', null] },
                  { $lte: ['$assignedAt', lateCutoff] },
                ],
              },
              1,
              0,
            ],
          },
        },

        overdueFollowUps: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $not: [{ $in: ['$status', TERMINAL_STATUSES] }] },
                  { $ne: ['$nextFollowUpAt', null] },
                  { $lte: ['$nextFollowUpAt', now] },
                ],
              },
              1,
              0,
            ],
          },
        },

        open: { $sum: { $cond: [{ $not: [{ $in: ['$status', TERMINAL_STATUSES] }] }, 1, 0] } },
        contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
        enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        taken: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$previousAssignees', []] } }, 0] }, 1, 0] } },
        avgResponseMinutes: {
          $avg: {
            $cond: [
              CONTACTED,
              RESPONSE_MINUTES,
              null,
            ],
          },
        },
      },
    },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'agent' } },
    { $unwind: '$agent' },
    { $lookup: { from: 'branches', localField: 'agent.branch', foreignField: '_id', as: 'branch' } },
    { $unwind: { path: '$branch', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0,
        agentId: '$_id',
        name: '$agent.name',
        email: '$agent.email',
        role: '$agent.role',
        isAvailable: '$agent.isAvailable',
        branch: { _id: '$branch._id', name: '$branch.name', code: '$branch.code' },
        assigned: 1,
        open: 1,
        contacted: 1,
        enrolled: 1,
        unanswered: 1,
        late: 1,
        overdueFollowUps: 1,
        taken: 1,
        avgResponseMinutes: { $round: [{ $ifNull: ['$avgResponseMinutes', 0] }, 0] },
        // One number to sort by: everything waiting on this person.
        pending: { $add: ['$unanswered', '$overdueFollowUps'] },
      },
    },
    { $sort: { pending: -1, assigned: -1 } },
  ]);

  // "Agents with a lot still pending" is relative to the team, not a fixed
  // number: five open leads is a crisis in a branch that gets ten a day and
  // normal in one that gets a hundred. The threshold is the team average plus
  // half again, with a floor so a quiet day cannot flag everybody.
  const totalPending = rows.reduce((n, r) => n + r.pending, 0);
  const avgPending = rows.length > 0 ? totalPending / rows.length : 0;
  const threshold = Math.max(3, Math.ceil(avgPending * 1.5));

  return {
    agents: rows.map((r) => ({ ...r, needsAttention: r.pending >= threshold && r.pending > 0 })),
    summary: {
      agents: rows.length,
      assigned: rows.reduce((n, r) => n + r.assigned, 0),
      unanswered: rows.reduce((n, r) => n + r.unanswered, 0),
      late: rows.reduce((n, r) => n + r.late, 0),
      overdueFollowUps: rows.reduce((n, r) => n + r.overdueFollowUps, 0),
      pending: totalPending,
      attentionThreshold: threshold,
      responseMinutes: LEAD_RESPONSE_MINUTES,
    },
  };
}

/*
  One campaign name, folded.

  Grouping and addressing have to agree. The list folds case and whitespace
  so a name entered two ways in the ads manager is one campaign; if the detail
  page then matched the displayed spelling exactly, clicking the row would open
  a subset of the row and the two pages would disagree about the same campaign.
  Both use this.
*/
const CAMPAIGN_KEY = { $toLower: { $trim: { input: '$meta.campaignName' } } };

/** The same fold, applied to a name arriving from the browser. */
const campaignKey = (name) => String(name ?? '').trim().toLowerCase();

/**
 * Campaign-by-campaign results, for the media buyer.
 *
 * One line per campaign name, with the networks it ran on listed inside it.
 *
 * It used to be one line per name *and* network, so a campaign running on
 * Meta and TikTok appeared twice, and a media buyer scrolling for "دبلومة
 * المحاسبة" found it in two places with two sets of numbers and no total.
 * Folding them together without keeping the split would have been worse —
 * a campaign that works on one platform and not the other reads as mediocre
 * on both — so each row now carries its per-network breakdown, and the
 * headline figure is the campaign as a whole.
 *
 * The name is folded to lower case and trimmed for grouping, the same way
 * courses are, so "Digital Marketing" and "digital marketing " from two ad
 * sets are one campaign. One real spelling is kept for display.
 *
 * `untouched` is the number nobody has called yet. It belongs next to the
 * spend figures because a campaign whose leads are never answered looks
 * identical to a campaign whose leads are worthless, and the two call for
 * opposite decisions.
 */
export async function getCampaignPerformance(scope, range, { network } = {}) {
  const match = {
    ...rangeMatch(scope, range.start, range.end),
    'meta.campaignName': { $nin: [null, ''] },
    ...(network ? { 'meta.network': network } : {}),
  };

  const rows = await Lead.aggregate([
    { $match: match },
    // Per name *and* network first, so the split survives the fold.
    {
      $group: {
        _id: { key: CAMPAIGN_KEY, network: '$meta.network' },
        // Trimmed, because which spelling $first lands on is arbitrary and a
        // name carrying a stray trailing space is the one it must not show.
        name: { $first: { $trim: { input: '$meta.campaignName' } } },
        leads: { $sum: 1 },
        contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
        interested: {
          $sum: { $cond: [{ $in: ['$status', INTERESTED_STATUSES] }, 1, 0] },
        },
        notInterested: {
          $sum: { $cond: [{ $in: ['$status', LOST_STATUSES] }, 1, 0] },
        },
        untouched: { $sum: { $cond: [NOT_CONTACTED, 1, 0] } },
        enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        revenue: {
          $sum: { $cond: [{ $in: ['$status', WON_STATUSES] }, { $ifNull: ['$dealValue', 0] }, 0] },
        },
        firstLeadAt: { $min: '$createdAt' },
        lastLeadAt: { $max: '$createdAt' },
      },
    },
    // Then the campaign as a whole, carrying its networks with it.
    {
      $group: {
        _id: '$_id.key',
        name: { $first: '$name' },
        leads: { $sum: '$leads' },
        contacted: { $sum: '$contacted' },
        interested: { $sum: '$interested' },
        notInterested: { $sum: '$notInterested' },
        untouched: { $sum: '$untouched' },
        enrolled: { $sum: '$enrolled' },
        revenue: { $sum: '$revenue' },
        firstLeadAt: { $min: '$firstLeadAt' },
        lastLeadAt: { $max: '$lastLeadAt' },
        networks: {
          $push: {
            network: '$_id.network',
            leads: '$leads',
            contacted: '$contacted',
            interested: '$interested',
            enrolled: '$enrolled',
            untouched: '$untouched',
            revenue: '$revenue',
          },
        },
      },
    },
    {
      $project: {
        _id: 0,
        // The folded key, for addressing the campaign without depending on
        // which spelling happened to be kept for display.
        key: '$_id',
        campaign: '$name',
        leads: 1,
        contacted: 1,
        interested: 1,
        notInterested: 1,
        untouched: 1,
        enrolled: 1,
        revenue: 1,
        firstLeadAt: 1,
        lastLeadAt: 1,
        networks: 1,
        contactRate: pct('$contacted', '$leads'),
        interestRate: pct('$interested', '$leads'),
        conversionRate: pct('$enrolled', '$leads'),
        untouchedRate: pct('$untouched', '$leads'),
      },
    },
    { $sort: { leads: -1 } },
  ]);

  // Strongest platform first inside each row, so the eye lands on where the
  // campaign actually worked.
  for (const row of rows) row.networks.sort((a, b) => b.leads - a.leads);

  // The averages the detail page compares a single campaign against. Computed
  // from the same rows the caller is allowed to see, so a team leader's
  // "average" is their branch's average and not the centre's.
  const totals = rows.reduce(
    (acc, r) => ({
      campaigns: acc.campaigns + 1,
      leads: acc.leads + r.leads,
      contacted: acc.contacted + r.contacted,
      interested: acc.interested + r.interested,
      enrolled: acc.enrolled + r.enrolled,
      revenue: acc.revenue + r.revenue,
      untouched: acc.untouched + r.untouched,
    }),
    { campaigns: 0, leads: 0, contacted: 0, interested: 0, enrolled: 0, revenue: 0, untouched: 0 },
  );

  const rate = (n, d) => (d > 0 ? +((n / d) * 100).toFixed(1) : 0);

  return {
    campaigns: rows,
    average: {
      ...totals,
      leadsPerCampaign: totals.campaigns > 0 ? +(totals.leads / totals.campaigns).toFixed(1) : 0,
      contactRate: rate(totals.contacted, totals.leads),
      interestRate: rate(totals.interested, totals.leads),
      conversionRate: rate(totals.enrolled, totals.leads),
      untouchedRate: rate(totals.untouched, totals.leads),
    },
  };
}

/**
 * Everything about one campaign: its totals, how its leads were spread across
 * the sales team, its daily shape, and how it compares with the rest.
 *
 * The campaign is addressed by name because that is all the ad networks give
 * us — there is no campaign collection. The name is compared, never used as a
 * pattern, so a campaign called "KPI (2026)" cannot be mistaken for a regex.
 *
 * Matched on the folded name, the same fold the list groups by, so the detail
 * covers exactly the row that was clicked — every spelling of the name and, by
 * default, every network it ran on. Pass `network` to narrow it to one.
 */
export async function getCampaignDetail(scope, range, { campaign, network }) {
  const match = {
    ...rangeMatch(scope, range.start, range.end),
    'meta.campaignName': { $nin: [null, ''] },
    $expr: { $eq: [CAMPAIGN_KEY, campaignKey(campaign)] },
    ...(network ? { 'meta.network': network } : {}),
  };

  const [totalsRow, byStatus, byAgent, daily, adSets, all] = await Promise.all([
    Lead.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          leads: { $sum: 1 },
          contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
          interested: { $sum: { $cond: [{ $in: ['$status', INTERESTED_STATUSES] }, 1, 0] } },
          notInterested: { $sum: { $cond: [{ $in: ['$status', LOST_STATUSES] }, 1, 0] } },
          untouched: { $sum: { $cond: [NOT_CONTACTED, 1, 0] } },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          unassigned: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$assignedTo', null] }, null] }, 1, 0] } },
          revenue: {
            $sum: { $cond: [{ $in: ['$status', WON_STATUSES] }, { $ifNull: ['$dealValue', 0] }, 0] },
          },
          avgResponseMinutes: {
            $avg: {
              $cond: [
                CONTACTED,
                RESPONSE_MINUTES,
                null,
              ],
            },
          },
          firstLeadAt: { $min: '$createdAt' },
          lastLeadAt: { $max: '$createdAt' },
        },
      },
    ]),

    Lead.aggregate([
      { $match: match },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),

    // How the campaign's leads were spread across the team, and what each
    // person did with them. This is the join the media buyer cannot make by
    // hand: "my campaign converts badly" and "my campaign went to the agent
    // who answers nothing" look the same from the ads manager.
    Lead.aggregate([
      { $match: { ...match, assignedTo: { $ne: null } } },
      {
        $group: {
          _id: '$assignedTo',
          leads: { $sum: 1 },
          contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
          interested: { $sum: { $cond: [{ $in: ['$status', INTERESTED_STATUSES] }, 1, 0] } },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          untouched: { $sum: { $cond: [NOT_CONTACTED, 1, 0] } },
        },
      },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'agent' } },
      { $unwind: '$agent' },
      {
        $project: {
          _id: 0,
          agentId: '$_id',
          name: '$agent.name',
          leads: 1,
          contacted: 1,
          interested: 1,
          enrolled: 1,
          untouched: 1,
          conversionRate: pct('$enrolled', '$leads'),
        },
      },
      { $sort: { leads: -1 } },
    ]),

    Lead.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: DEFAULT_TIMEZONE } },
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        },
      },
      { $sort: { _id: 1 } },
      { $project: { _id: 0, date: '$_id', leads: 1, enrolled: 1 } },
    ]),

    // Which ad set inside the campaign actually worked.
    Lead.aggregate([
      { $match: { ...match, 'meta.adSetName': { $nin: [null, ''] } } },
      {
        $group: {
          _id: '$meta.adSetName',
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        },
      },
      { $sort: { leads: -1 } },
      { $limit: 12 },
      { $project: { _id: 0, adSet: '$_id', leads: 1, enrolled: 1, conversionRate: pct('$enrolled', '$leads') } },
    ]),

    // The comparison baseline: every campaign the caller may see.
    getCampaignPerformance(scope, range, { network }),
  ]);

  const t = totalsRow[0];
  if (!t) return null;

  const rate = (n, d) => (d > 0 ? +((n / d) * 100).toFixed(1) : 0);
  const statusCounts = Object.fromEntries(LEAD_STATUS_VALUES.map((s) => [s, 0]));
  byStatus.forEach((r) => {
    statusCounts[r._id] = r.n;
  });

  const totals = {
    leads: t.leads,
    contacted: t.contacted,
    interested: t.interested,
    notInterested: t.notInterested,
    untouched: t.untouched,
    enrolled: t.enrolled,
    unassigned: t.unassigned,
    revenue: t.revenue,
    avgResponseMinutes: t.avgResponseMinutes != null ? Math.round(t.avgResponseMinutes) : null,
    firstLeadAt: t.firstLeadAt,
    lastLeadAt: t.lastLeadAt,
    contactRate: rate(t.contacted, t.leads),
    interestRate: rate(t.interested, t.leads),
    conversionRate: rate(t.enrolled, t.leads),
    untouchedRate: rate(t.untouched, t.leads),
    costPerLead: null, // the ad networks' spend API is not connected
  };

  const avg = all.average;
  const delta = (mine, theirs) => +(mine - theirs).toFixed(1);

  return {
    campaign,
    network: network ?? null,
    totals,
    byStatus: statusCounts,
    byAgent,
    daily,
    adSets,
    // Ranked among the campaigns in the same period, so "second of nine" can
    // be said rather than "6.2%", which means nothing on its own.
    comparison: {
      campaigns: avg.campaigns,
      rankByLeads: all.campaigns.findIndex((c) => c.key === campaignKey(campaign)) + 1 || null,
      rankByConversion:
        [...all.campaigns].sort((a, b) => b.conversionRate - a.conversionRate)
          .findIndex((c) => c.key === campaignKey(campaign)) + 1 || null,
      average: avg,
      vsAverage: {
        leads: delta(totals.leads, avg.leadsPerCampaign),
        contactRate: delta(totals.contactRate, avg.contactRate),
        interestRate: delta(totals.interestRate, avg.interestRate),
        conversionRate: delta(totals.conversionRate, avg.conversionRate),
        untouchedRate: delta(totals.untouchedRate, avg.untouchedRate),
      },
    },
  };
}

/**
 * Everything about one salesperson, for their own page.
 *
 * Separate from getAgentPerformance, which answers "who is doing well" for a
 * whole team in one row each. This answers "how is this person doing" and so
 * carries the series and breakdowns a single row has no space for.
 *
 * The scope is still applied: a team leader opening this for someone outside
 * their branch gets nothing, rather than a leaderboard they were not meant
 * to see widened one person at a time.
 *
 * @param {object} scope    the caller's visibility filter
 * @param {object} range    { start, end }
 * @param {string} agentId
 */
export async function getAgentDetail(scope, range, agentId) {
  const id = new mongoose.Types.ObjectId(String(agentId));

  const agent = await User.findOne({ _id: id, ...agentScope(scope) })
    .select('name email role branch isActive isAvailable createdAt')
    .populate('branch', 'name code')
    .lean();
  if (!agent) return null;

  const owned = { ...rangeMatch(scope, range.start, range.end), assignedTo: id };

  /*
    What this person is behind on, as of now — deliberately not filtered by
    the range above.

    A manager opening this page is asking "what is sitting on their desk
    today", and a lead that came in last month and still has nobody on it is
    the most overdue thing they own, not the least. Scoping these to the
    chosen period would hide exactly the oldest cases.
  */
  const now = new Date();
  const lateCutoff = new Date(now.getTime() - LEAD_RESPONSE_MINUTES * 60000);

  const lateMatch = {
    assignedTo: id,
    status: LEAD_STATUS.NEW,
    contactAttempts: 0,
    assignedAt: { $ne: null, $lte: lateCutoff },
  };

  const followUpMatch = {
    assignedTo: id,
    status: { $nin: TERMINAL_STATUSES },
    nextFollowUpAt: { $ne: null, $lte: now },
  };

  const WAITING_FIELDS = 'fullName phone status source assignedAt nextFollowUpAt createdAt contactAttempts';

  const [totals, daily, byStatus, bySource, lateLeads, followUpLeads, lateTotal, followUpTotal, openTotal] =
    await Promise.all([
    Lead.aggregate([
      { $match: owned },
      {
        $group: {
          _id: null,
          leads: { $sum: 1 },
          contacted: { $sum: { $cond: [CONTACTED, 1, 0] } },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          revenue: {
            $sum: {
              $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, { $ifNull: ['$dealValue', 0] }, 0],
            },
          },
          avgResponseMinutes: {
            $avg: {
              $cond: [
                CONTACTED,
                RESPONSE_MINUTES,
                null,
              ],
            },
          },
        },
      },
    ]),

    // One point per day, zero-filled, so a quiet week reads as a flat line
    // rather than a chart that silently skips the days nobody worked.
    Lead.aggregate([
      { $match: owned },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: DEFAULT_TIMEZONE } },
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        },
      },
      { $sort: { _id: 1 } },
    ]),

    Lead.aggregate([{ $match: owned }, { $group: { _id: '$status', n: { $sum: 1 } } }]),

    Lead.aggregate([
      { $match: owned },
      {
        $group: {
          _id: '$source',
          leads: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
        },
      },
      { $sort: { leads: -1 } },
    ]),

    // Oldest first in both lists: the one that has been waiting longest is
    // the one to call first, and it is the one a page capped at 25 rows
    // would otherwise push off the bottom.
    Lead.find(lateMatch).sort({ assignedAt: 1 }).limit(25).select(WAITING_FIELDS).lean(),
    Lead.find(followUpMatch).sort({ nextFollowUpAt: 1 }).limit(25).select(WAITING_FIELDS).lean(),

    // The true totals, so a capped list never understates the problem.
    Lead.countDocuments(lateMatch),
    Lead.countDocuments(followUpMatch),
    Lead.countDocuments({ assignedTo: id, status: { $nin: TERMINAL_STATUSES } }),
  ]);

  const t = totals[0] ?? {};
  const series = fillDays(daily, range.start, range.end);

  return {
    agent: {
      _id: agent._id,
      name: agent.name,
      email: agent.email,
      role: agent.role,
      branch: agent.branch,
      isActive: agent.isActive,
      isAvailable: agent.isAvailable,
      joinedAt: agent.createdAt,
    },
    totals: {
      leads: t.leads ?? 0,
      contacted: t.contacted ?? 0,
      enrolled: t.enrolled ?? 0,
      revenue: t.revenue ?? 0,
      // Of the leads they were given, how many enrolled. The number the
      // whole page exists to explain.
      conversion: t.leads ? Math.round(((t.enrolled ?? 0) / t.leads) * 1000) / 10 : 0,
      avgResponseMinutes: Math.round(t.avgResponseMinutes ?? 0),
    },
    series,
    byStatus: Object.fromEntries(byStatus.map((r) => [r._id, r.n])),
    bySource: bySource.map((r) => ({ source: r._id, leads: r.leads, enrolled: r.enrolled })),

    /*
      The backlog, as it stands now. `counts` are the real totals and the
      arrays are the first 25 of each — the page says so rather than quietly
      showing a short list, because "three late" and "three hundred late"
      call for very different conversations.
    */
    waiting: {
      counts: {
        late: lateTotal,
        followUps: followUpTotal,
        open: openTotal,
        responseMinutes: LEAD_RESPONSE_MINUTES,
      },
      late: lateLeads,
      followUps: followUpLeads,
    },
  };
}
