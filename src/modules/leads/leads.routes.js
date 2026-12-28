import { Router } from 'express';
import { z } from 'zod';
import Lead from '../../models/Lead.js';
import Branch from '../../models/Branch.js';
import { boundary } from '../../utils/day.js';
import Activity from '../../models/Activity.js';
import Assignment from '../../models/Assignment.js';
import {
  authenticate,
  requireAdmin,
  requireLeader,
  requireBranchInsight,
  requireTeamManager,
} from '../../middleware/auth.js';
import { validate, q } from '../../middleware/validate.js';
import { leadScopeFilter, canAccessLead, canModifyLead, assertCanAssignWithin } from '../../middleware/scope.js';
import {
  ACTIVITY_TYPE_VALUES,
  ACTIVITY_TYPE,
  CALL_OUTCOME_VALUES,
  LEAD_SOURCE,
  LEAD_STATUS,
  SOURCE_NETWORK,
  LEAD_SOURCE_VALUES,
  LEAD_STATUS_VALUES,
  LEAD_DATA_ISSUE_VALUES,
  ROLES,
  TERMINAL_STATUSES,
} from '../../config/constants.js';
import { asyncHandler, notFound, forbidden, badRequest } from '../../utils/errors.js';
import logger from '../../utils/logger.js';
import { intakeLead, changeLeadStatus, logContact } from '../../services/lead.service.js';
import { importLeads } from '../../services/import.service.js';
import { buildLeadExport, EXPORT_COLUMNS, EXPORT_MAX_ROWS } from '../../services/export.service.js';
import { reassignLead, distributeUnassigned, assignLead } from '../../services/distribution.service.js';

const router = Router();
router.use(authenticate);

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');

/** Load a lead and enforce visibility in one step. */
async function loadLead(req) {
  const lead = await Lead.findById(req.params.id)
    .populate('assignedTo', 'name email phone')
    .populate('branch', 'code name');

  if (!lead) throw notFound('Lead not found');
  if (!canAccessLead(req.user, lead)) throw forbidden('You do not have access to this lead');
  return lead;
}

/**
 * Same lookup, but for routes that change the record. Reading and writing are
 * separate permissions: a media buyer sees the whole branch pipeline and may
 * not touch any of it, so every mutating route must load through this instead
 * of loadLead.
 */
async function loadLeadForWrite(req) {
  const lead = await loadLead(req);
  if (!canModifyLead(req.user, lead)) {
    throw forbidden('Your role can view this lead but not change it', { code: 'READ_ONLY_ROLE' });
  }
  return lead;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

const listQuerySchema = z.object({
  status: z.union([z.enum(LEAD_STATUS_VALUES), z.array(z.enum(LEAD_STATUS_VALUES))]).optional(),
  source: z.enum(LEAD_SOURCE_VALUES).optional(),
  branch: objectId.optional(),
  courseRaw: z.string().trim().max(160).optional(),
  // The campaign a lead came from, so the campaign page can hand over the
  // leads behind its figures instead of only describing them.
  campaign: z.string().trim().max(300).optional(),
  assignedTo: z.union([objectId, z.literal('unassigned'), z.literal('me')]).optional(),
  search: z.string().trim().max(120).optional(),
  // Kept as text, not coerced. z.coerce.date() turns "2026-12-13" into UTC
  // midnight, which is 04:00 on the 13th in Dubai — so "today" quietly began
  // four hours late and swept in four hours of yesterday at the other end.
  from: z.string().trim().min(1).optional(),
  to: z.string().trim().min(1).optional(),
  followUpDue: z.enum(['true', 'false']).optional(),
  // Leads that arrived incomplete, and leads from a platform's testing tool.
  dataIssue: z.enum([...LEAD_DATA_ISSUE_VALUES, 'any']).optional(),
  isTest: z.enum(['true', 'false']).optional(),
  cold: z.enum(['true', 'false', 'any']).optional(),
  open: z.enum(['true', 'false']).optional(),
  sort: z.enum(['newest', 'oldest', 'activity', 'followup']).default('newest'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const SORTS = {
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  activity: { lastActivityAt: -1 },
  followup: { nextFollowUpAt: 1 },
};

/**
 * Translate the list query into a Lead filter, already narrowed by the caller's
 * scope. Shared with the export route so a filtered screen and the file it
 * produces can never disagree about what the filter meant.
 */

/**
 * Make a user-supplied string safe to put inside a $regex.
 *
 * A search box is a regex engine otherwise: someone typing "c++" gets a
 * syntax error back, and "(a+)+$" against a large collection is a denial of
 * service rather than a search.
 */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildLeadFilter(req, p) {
  const filter = { ...leadScopeFilter(req.user), isDuplicate: false };

  if (p.status) filter.status = Array.isArray(p.status) ? { $in: p.status } : p.status;
  if (p.source) filter.source = p.source;
  // A course is a name now, not a row, so this is a match on the text the ad
  // asked for — anchored and case-insensitive, which is what makes the
  // dashboard's course tiles clickable through to the leads behind them.
  if (p.courseRaw) filter.courseRaw = { $regex: `^${escapeRegex(p.courseRaw)}$`, $options: 'i' };
  /*
    Anchored and escaped, so a campaign called "KPI (2026)" is a name and not
    a pattern. Case and surrounding whitespace are ignored, matching the fold
    the campaign pages group by: a name that reads as one campaign on the
    analytics page has to open as one list here, and an ad set that entered
    the name with a trailing space is still the same campaign.
  */
  if (p.campaign) {
    filter['meta.campaignName'] = {
      $regex: `^\\s*${escapeRegex(p.campaign.trim())}\\s*$`,
      $options: 'i',
    };
  }

  // Admins may narrow to a branch; everyone else is already narrowed by scope.
  if (p.branch && req.user.role === ROLES.ADMIN) filter.branch = p.branch;

  if (p.assignedTo) {
    if (p.assignedTo === 'unassigned') {
      if (req.user.role === ROLES.AGENT) throw forbidden('Agents cannot browse the unassigned queue');
      filter.assignedTo = null;
    } else if (p.assignedTo === 'me') {
      filter.assignedTo = req.user._id;
    } else if (req.user.role !== ROLES.AGENT) {
      filter.assignedTo = p.assignedTo;
    }
  }

  if (p.dataIssue) filter.dataIssue = p.dataIssue === 'any' ? { $ne: null } : p.dataIssue;

  // Test leads are noise in every normal view, so they are hidden unless
  // asked for by name — the media buyer checking their own test delivery.
  filter.isTest = p.isTest === 'true' ? true : { $ne: true };

  // Fresh by default, cold only when asked for. Defaulting the other way
  // would mean every existing screen silently filled up with old lists the
  // first time anyone imported one.
  if (p.cold === 'true') filter.isCold = true;
  else if (p.cold === 'any') delete filter.isCold;
  else filter.isCold = { $ne: true };

  if (p.open === 'true') filter.status = { $nin: TERMINAL_STATUSES };
  if (p.open === 'false') filter.status = { $in: TERMINAL_STATUSES };

  if (p.followUpDue === 'true') {
    filter.nextFollowUpAt = { $ne: null, $lte: new Date() };
    filter.status = { $nin: TERMINAL_STATUSES };
  }

  if (p.from || p.to) {
    filter.createdAt = {};
    if (p.from) filter.createdAt.$gte = boundary(p.from, 'start');
    if (p.to) filter.createdAt.$lte = boundary(p.to, 'end');
  }

  if (p.search) {
    filter.$or = [
      { fullName: { $regex: escapeRegex(p.search), $options: 'i' } },
      { phone: { $regex: escapeRegex(p.search.replace(/\D/g, '')), $options: 'i' } },
      { email: { $regex: escapeRegex(p.search), $options: 'i' } },
      { courseRaw: { $regex: escapeRegex(p.search), $options: 'i' } },
    ];
  }

  return filter;
}

router.get(
  '/',
  validate(listQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const filter = buildLeadFilter(req, p);

    const [items, total] = await Promise.all([
      Lead.find(filter)
        .populate('assignedTo', 'name email')
        .populate('branch', 'code name')
        .sort(SORTS[p.sort])
        .skip((p.page - 1) * p.limit)
        .limit(p.limit),
      Lead.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      pagination: { page: p.page, limit: p.limit, total, pages: Math.ceil(total / p.limit) },
    });
  }),
);

/** Counts per pipeline stage, for the kanban column headers. */
router.get(
  '/stats/pipeline',
  asyncHandler(async (req, res) => {
    // Counted over the same pile the list below it is showing. A fresh
    // header reading 5,000 above a list of 30 is not a summary of anything.
    const match = { ...leadScopeFilter(req.user), isDuplicate: false, isTest: { $ne: true } };
    if (req.query.cold === 'true') match.isCold = true;
    else if (req.query.cold !== 'any') match.isCold = { $ne: true };

    // The strip counts whatever the list below it is showing, range
    // included. A tab reading "new 90" above a list of 45 is not a summary,
    // it is a contradiction — and the one people believe is the big number.
    if (req.query.from || req.query.to) {
      match.createdAt = {};
      if (req.query.from) match.createdAt.$gte = boundary(req.query.from, 'start');
      if (req.query.to) match.createdAt.$lte = boundary(req.query.to, 'end');
    }

    const rows = await Lead.aggregate([{ $match: match }, { $group: { _id: '$status', n: { $sum: 1 } } }]);

    const counts = Object.fromEntries(LEAD_STATUS_VALUES.map((s) => [s, 0]));
    rows.forEach((r) => {
      counts[r._id] = r.n;
    });

    res.json({ success: true, data: counts });
  }),
);

/** The agent's own work queue: overdue follow-ups first, then untouched leads. */
router.get(
  '/my/queue',
  asyncHandler(async (req, res) => {
    // The queue is "what should I do next", and the answer is never a
    // spreadsheet row from last spring while today's enquiries are waiting.
    // Cold records are worked from their own page, deliberately.
    const base = {
      assignedTo: req.user._id,
      isDuplicate: false,
      isCold: { $ne: true },
      status: { $nin: TERMINAL_STATUSES },
    };

    const [dueFollowUps, untouched] = await Promise.all([
      Lead.find({ ...base, nextFollowUpAt: { $ne: null, $lte: new Date() } })
        .sort({ nextFollowUpAt: 1 })
        .limit(50),
      Lead.find({ ...base, contactAttempts: 0 })
        .sort({ createdAt: 1 })
        .limit(50),
    ]);

    res.json({ success: true, data: { dueFollowUps, untouched } });
  }),
);

// ---------------------------------------------------------------------------
// Read one
// ---------------------------------------------------------------------------

/**
 * Bulk import from a spreadsheet. Open to every role — what changes is where
 * the leads land, which the service decides from the caller's role rather than
 * from anything the browser sends.
 */
/**
 * Move spreadsheet uploads that predate the imported list into it.
 *
 * `isCold` is newer than the records it describes. A lead written before the
 * field existed carries no such field, and a query for "not cold" matches a
 * missing one — so every sheet uploaded before this month stayed in the main
 * list, mixed in with the leads the centre is paying for right now. That is
 * the whole thing the split exists to prevent.
 *
 * Here rather than only in a script because reaching a deployed database from
 * a laptop means holding its password, and the person who should decide this
 * is already signed in as an admin. Counting is the default; writing needs
 * `apply`, so the numbers can be read before anything moves.
 */
router.post(
  '/maintenance/backfill-imported',
  requireAdmin,
  validate(
    z.object({
      apply: z.boolean().optional().default(false),
      /**
       * Only leads nobody has rung.
       *
       * Not the status alone. Logging a call bumps the attempt count and
       * stamps firstContactedAt while leaving the status where it was, so an
       * agent who rings someone and writes up the call still has a lead
       * marked "new" that has plainly been contacted. Filing those away hides
       * a conversation already under way.
       */
      onlyNew: z.boolean().optional().default(true),
    }),
  ),
  asyncHandler(async (req, res) => {
    const { apply, onlyNew } = req.body;

    const untouched = {
      status: LEAD_STATUS.NEW,
      contactAttempts: { $in: [0, null] },
      firstContactedAt: { $in: [null, undefined] },
    };
    // Someone who has shown interest is not cold, whatever list they arrived
    // on — the same rule the CRM applies from now on, read backwards.
    const live = [LEAD_STATUS.INTERESTED, LEAD_STATUS.ENROLLED];

    const pending = { source: LEAD_SOURCE.IMPORT, isCold: { $exists: false } };
    const filter = { ...pending, ...(onlyNew ? untouched : { status: { $nin: live } }) };

    const [total, waiting, matched, rungButNew, breakdown] = await Promise.all([
      Lead.countDocuments({ source: LEAD_SOURCE.IMPORT }),
      Lead.countDocuments(pending),
      Lead.countDocuments(filter),
      Lead.countDocuments({
        ...pending,
        status: LEAD_STATUS.NEW,
        $or: [{ contactAttempts: { $gt: 0 } }, { firstContactedAt: { $ne: null } }],
      }),
      Lead.aggregate([{ $match: pending }, { $group: { _id: '$status', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    ]);

    let moved = 0;
    if (apply) {
      const result = await Lead.updateMany(filter, { $set: { isCold: true } });
      moved = result.modifiedCount;
      logger.info(`Backfill moved ${moved} imported leads into the imported list (onlyNew=${onlyNew})`);
    }

    res.json({
      success: true,
      data: {
        applied: apply,
        onlyNew,
        imported: total,
        withoutFlag: waiting,
        wouldMove: matched,
        moved,
        // The number the choice turns on: still "new", already rung, and so
        // left with sales when onlyNew is set.
        newButAlreadyRung: rungButNew,
        byStatus: Object.fromEntries(breakdown.map((r) => [r._id, r.n])),
      },
    });
  }),
);

const importSchema = z.object({
  rows: z.array(z.record(z.any())).min(1),
  branch: z.string().optional(),
  dryRun: z.boolean().optional(),
  /**
   * Hand the rows straight to agents, rather than parking them.
   *
   * Defaults to false, and the default is the point. A spreadsheet is a
   * backlog, not a queue of people waiting by the phone: three thousand rows
   * distributed at once buried every agent, and the response clock then
   * declared the lot of them late and shuffled them into the unassigned pile.
   * Parking by default leaves the leader to release them at a pace the team
   * can answer.
   */
  distribute: z.boolean().optional().default(false),

  /**
   * Where these people came from, when the uploader knows.
   *
   * Left out, every row is stamped "import", which answers nothing: a sheet
   * from the old CRM, a stack of walk-in cards and an exhibition list all
   * reported as the same channel, so the walk-ins never showed up in any
   * channel figure. Naming it puts them where they belong.
   */
  source: z.enum(LEAD_SOURCE_VALUES).optional(),
});

router.post(
  '/import',
  validate(importSchema),
  asyncHandler(async (req, res) => {
    const result = await importLeads(req.body.rows, {
      user: req.user,
      branch: req.body.branch,
      dryRun: req.body.dryRun === true,
      distribute: req.body.distribute === true,
      source: req.body.source,
    });
    res.status(result.dryRun ? 200 : 201).json({ success: true, data: result });
  }),
);

/**
 * Export the current view to a spreadsheet.
 *
 * Every role may export; what comes out is whatever that role can already see,
 * narrowed further by the same filters the screen was showing. The server
 * returns rows and the browser writes the workbook, so the column headings come
 * out in the language the person is using.
 */
router.get(
  '/export',
  validate(listQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const filter = buildLeadFilter(req, q(req));
    const rows = await buildLeadExport(req.user, filter);

    res.json({
      success: true,
      data: { rows, columns: EXPORT_COLUMNS, total: rows.length, truncated: rows.length >= EXPORT_MAX_ROWS },
    });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const lead = await loadLead(req);
    const activities = await Activity.find({ lead: lead._id })
      .populate('actor', 'name role')
      .populate('fromUser toUser', 'name')
      .sort({ createdAt: -1 })
      .limit(200);

    res.json({ success: true, data: { lead, activities } });
  }),
);


/** Why this lead landed where it did. Read-only, so media buyers see it too. */
router.get(
  '/:id/assignments',
  requireBranchInsight,
  asyncHandler(async (req, res) => {
    const lead = await loadLead(req);
    const history = await Assignment.find({ lead: lead._id })
      .populate('assignedTo previousAssignee assignedBy', 'name email')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: history });
  }),
);

// ---------------------------------------------------------------------------
// Create (manual entry: walk-in, phone call, referral)
// ---------------------------------------------------------------------------

const createSchema = z.object({
  fullName: z.string().trim().min(2).max(160),
  phone: z.string().trim().min(6),
  email: z.string().email().optional().or(z.literal('')),
  branch: objectId.optional(),
  courseRaw: z.string().trim().max(160).optional(),
  source: z.enum(LEAD_SOURCE_VALUES).default(LEAD_SOURCE.MANUAL),
  // Someone entering an ad enquiry by hand can say which campaign it came
  // from, so it lands in that campaign's figures rather than nowhere.
  campaignName: z.string().trim().max(300).optional(),
  tags: z.array(z.string().trim()).default([]),
  note: z.string().trim().max(2000).optional(),
  autoAssign: z.boolean().default(true),

  /** Record a second registration for someone already in the CRM. */
  anotherRegistration: z.boolean().optional(),
});

router.post(
  '/',
  validate(createSchema),
  asyncHandler(async (req, res) => {
    const { note, autoAssign, campaignName, anotherRegistration, ...draft } = req.body;
    if (!draft.email) delete draft.email;

    // A hand-entered Facebook lead is still a Facebook lead. Without this the
    // platform breakdown and the campaign pages, which both match on
    // meta.network, would simply not see it.
    const network = SOURCE_NETWORK[draft.source];
    if (network) {
      draft.meta = { network, ...(campaignName ? { campaignName } : {}) };
    }

    // An agent entering a walk-in gets it in their own branch, assigned to them.
    if (req.user.role === ROLES.AGENT) {
      draft.branch = String(req.user.branch?._id ?? req.user.branch);
    } else if (!draft.branch) {
      draft.branch = req.user.branch ? String(req.user.branch?._id ?? req.user.branch) : undefined;
    }
    if (!draft.branch) throw badRequest('A branch is required');

    const { lead, duplicate } = await intakeLead(draft, {
      autoAssign: req.user.role === ROLES.AGENT ? false : autoAssign,
      createdBy: req.user._id,
      /*
        The same number is refused, unless somebody says they mean it.

        Refusing is right by default: two agents ringing one person is how a
        centre loses them, and the usual cause of a repeated number is a
        customer enquiring twice. But a trainee who enrols on a second
        diploma in the same month is not a mistake, and the block made that
        impossible to record — the customer file was built to show several
        registrations and nothing could create the second one inside the
        thirty-day window.

        So the deliberate case gets a door of its own, opened from the
        customer's own file where the existing registrations are on screen.
        The accidental case still hits the wall.
      */
      throwOnDuplicate: anotherRegistration !== true,
      allowDuplicate: anotherRegistration === true,
    });

    // Manually entered by an agent: they keep it themselves.
    if (req.user.role === ROLES.AGENT && !lead.assignedTo) {
      await reassignLead(lead, req.user._id, req.user);
    }

    if (note) {
      await logContact(lead, req.user, { type: ACTIVITY_TYPE.NOTE, note });
    }

    res.status(201).json({ success: true, data: lead, duplicate });
  }),
);

// ---------------------------------------------------------------------------
// Update the record itself
// ---------------------------------------------------------------------------

const updateSchema = z.object({
  fullName: z.string().trim().min(2).max(160).optional(),
  phone: z.string().trim().min(6).optional(),
  email: z.string().email().optional().or(z.literal('')),
  courseRaw: z.string().trim().max(160).optional(),
  countryRaw: z.string().trim().max(80).optional().or(z.literal('')),
  branch: objectId.optional(),
  tags: z.array(z.string().trim()).optional(),
  dealValue: z.coerce.number().min(0).optional(),
  nextFollowUpAt: z.coerce.date().nullable().optional(),
});

router.patch(
  '/:id',
  validate(updateSchema),
  asyncHandler(async (req, res) => {
    const lead = await loadLeadForWrite(req);

    // Moving a lead between branches is a routing decision, not data entry.
    if (req.body.branch && req.user.role !== ROLES.ADMIN) {
      throw forbidden('Only an admin can move a lead to another branch');
    }

    // What actually changed, before the assignment overwrites it. A customer
    // record edited by hand needs a trail: "who changed this number, and to
    // what" is the first question asked when a call goes to a stranger.
    //
    // Written the way a person reads it, not the way the schema spells it.
    // "courseRaw" and an ObjectId in a sales timeline are a note nobody can
    // use, which is the same as no note at all.
    const LABELS = {
      fullName: 'name',
      phone: 'phone',
      email: 'email',
      courseRaw: 'course',
      countryRaw: 'country',
      branch: 'branch',
      tags: 'tags',
      dealValue: 'deal value',
      nextFollowUpAt: 'follow-up',
    };
    const branchNames = new Map();
    if (req.body.branch !== undefined) {
      const ids = [lead.branch, req.body.branch].filter(Boolean).map(String);
      const docs = await Branch.find({ _id: { $in: ids } }).select('name').lean();
      docs.forEach((b) => branchNames.set(String(b._id), b.name?.ar || b.name?.en || String(b._id)));
    }
    const readable = (field, value) => {
      if (value === undefined || value === null || value === '') return '';
      if (field === 'branch') return branchNames.get(String(value)) ?? String(value);
      if (Array.isArray(value)) return value.join(', ');
      if (value instanceof Date) return value.toISOString().slice(0, 10);
      return String(value);
    };

    const changes = [];
    for (const [field, value] of Object.entries(req.body)) {
      const was = readable(field, lead.get(field));
      const now = readable(field, value);
      if (was !== now) changes.push(`${LABELS[field] ?? field}: ${was || '—'} → ${now || '—'}`);
    }

    Object.assign(lead, req.body);

    // A lead flagged for a missing or unusable number was parked out of the
    // way precisely so somebody could come and fix it. Fixing it is what this
    // route is for, so clear the flag rather than leaving the record stuck in
    // a queue it no longer belongs in.
    if (lead.dataIssue && lead.phone) lead.dataIssue = undefined;

    lead.lastActivityAt = new Date();
    await lead.save();

    if (changes.length > 0) {
      await logContact(lead, req.user, { type: ACTIVITY_TYPE.SYSTEM, note: changes.join(' · ') });
    }

    res.json({ success: true, data: lead });
  }),
);

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

const statusSchema = z.object({
  status: z.enum(LEAD_STATUS_VALUES),
  note: z.string().trim().max(2000).optional(),
  nextFollowUpAt: z.coerce.date().optional(),
  dealValue: z.coerce.number().min(0).optional(),
  lostReason: z.string().trim().max(500).optional(),
});

router.patch(
  '/:id/status',
  validate(statusSchema),
  asyncHandler(async (req, res) => {
    const lead = await loadLeadForWrite(req);
    const { status, ...extra } = req.body;
    const updated = await changeLeadStatus(lead, status, req.user, extra);
    res.json({ success: true, data: updated });
  }),
);

// ---------------------------------------------------------------------------
// Follow-up log
// ---------------------------------------------------------------------------

const activitySchema = z.object({
  type: z.enum(ACTIVITY_TYPE_VALUES).default(ACTIVITY_TYPE.NOTE),
  note: z.string().trim().max(4000).optional(),
  callOutcome: z.enum(CALL_OUTCOME_VALUES).optional(),
  callDurationSeconds: z.coerce.number().int().min(0).optional(),
  nextFollowUpAt: z.coerce.date().optional(),
});

router.post(
  '/:id/activities',
  validate(activitySchema),
  asyncHandler(async (req, res) => {
    const lead = await loadLeadForWrite(req);

    // These two are written by the system, never posted by a client.
    if ([ACTIVITY_TYPE.STATUS_CHANGE, ACTIVITY_TYPE.ASSIGNMENT].includes(req.body.type)) {
      throw badRequest('Status changes and assignments are recorded automatically');
    }

    const activity = await logContact(lead, req.user, req.body);
    res.status(201).json({ success: true, data: activity });
  }),
);

// ---------------------------------------------------------------------------
// Assignment
// ---------------------------------------------------------------------------

router.post(
  '/:id/assign',
  requireLeader,
  validate(z.object({ agentId: objectId })),
  asyncHandler(async (req, res) => {
    const lead = await loadLead(req);
    assertCanAssignWithin(req.user, lead.branch?._id ?? lead.branch);

    const result = await reassignLead(lead, req.body.agentId, req.user);
    res.json({ success: true, data: result });
  }),
);

/** Push one lead back through the automatic engine. */
router.post(
  '/:id/redistribute',
  requireLeader,
  asyncHandler(async (req, res) => {
    const lead = await loadLead(req);
    assertCanAssignWithin(req.user, lead.branch?._id ?? lead.branch);

    const result = await assignLead(lead, { force: true });
    res.json({ success: true, data: result });
  }),
);

/**
 * Drain the unassigned queue — after a branch comes back online, say.
 *
 * The media buyer is here alongside the team leader, which is the one place
 * they touch the pipeline. They are the ones who pause distribution, so they
 * have to be the ones who can start it again: a buyer who can stop the tap but
 * must find a team leader to open it will leave the queue standing. It only
 * hands leads to the rotation — it chooses nobody, and it is pinned to their
 * own branch below, same as a team leader's.
 */
router.post(
  '/distribute/unassigned',
  requireTeamManager,
  asyncHandler(async (req, res) => {
    const filter =
      req.user.role === ROLES.ADMIN ? {} : { branch: req.user.branch?._id ?? req.user.branch };
    const result = await distributeUnassigned(filter);
    res.json({ success: true, data: result });
  }),
);

export default router;
