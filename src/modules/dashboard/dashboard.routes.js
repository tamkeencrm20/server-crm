import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { authenticate, requireBranchInsight } from '../../middleware/auth.js';
import { validate, q } from '../../middleware/validate.js';
import { leadScopeFilter } from '../../middleware/scope.js';
import { ROLES } from '../../config/constants.js';
import { asyncHandler, forbidden, notFound } from '../../utils/errors.js';
import * as dash from './dashboard.service.js';
import { conversionEventHealth } from '../../services/metaConversions.service.js';

const router = Router();
router.use(authenticate);

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');

const rangeSchema = z.object({
  // Text, not a coerced Date: resolveRange snaps both ends in the centre's
  // timezone, and coercing "2026-12-13" to UTC midnight here would hand it a
  // moment that is already on the wrong side of the Dubai boundary.
  from: z.string().trim().min(1).optional(),
  to: z.string().trim().min(1).optional(),
  branch: objectId.optional(),
});

/**
 * Build the Lead filter this user is allowed to aggregate over. An admin may
 * additionally narrow to one branch; nobody else can widen past their own.
 */
function scopeFor(user, requestedBranch) {
  const scope = leadScopeFilter(user);
  if (requestedBranch) {
    if (user.role !== ROLES.ADMIN) throw forbidden('You can only view your own branch');
    // Cast it. Mongoose casts a string id for find() and countDocuments(),
    // but an aggregation pipeline is handed to the driver untouched — so a
    // string here matched nothing, and an admin picking a branch watched
    // every aggregated figure drop to zero while the plain counts beside
    // them stayed right. The scope a role produces is already an ObjectId,
    // which is why only the admin's own filter was affected.
    scope.branch = new mongoose.Types.ObjectId(String(requestedBranch));
  }
  return scope;
}

router.get(
  '/overview',
  validate(rangeSchema, 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const range = dash.resolveRange(p);
    const scope = scopeFor(req.user, p.branch);

    const [overview, trend] = await Promise.all([
      dash.getOverview(scope, range),
      dash.getDailyTrend(scope, range),
    ]);

    res.json({
      success: true,
      data: { range: { from: range.start, to: range.end, days: range.days }, overview, trend },
    });
  }),
);

/** Agent leaderboard — a leader sees their branch, an admin sees everyone. */
router.get(
  '/agents',
  requireBranchInsight,
  validate(rangeSchema, 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const range = dash.resolveRange(p);
    const rows = await dash.getAgentPerformance(scopeFor(req.user, p.branch), range);
    res.json({ success: true, data: rows });
  }),
);

/** Branch comparison — admin only, since it spans branches by definition. */
router.get(
  '/branches',
  validate(rangeSchema, 'query'),
  asyncHandler(async (req, res) => {
    if (req.user.role !== ROLES.ADMIN) throw forbidden('Branch comparison is available to admins only');
    const p = q(req);
    const rows = await dash.getBranchPerformance({}, dash.resolveRange(p));
    res.json({ success: true, data: rows });
  }),
);

/**
 * One salesperson's own page.
 *
 * Placed before any '/agents' route that could swallow it, and scoped like
 * every other panel — a leader asking for someone outside their branch gets
 * a 404, not a redacted page, because the existence of the person is itself
 * something they were not shown.
 */
router.get(
  '/agents/:id',
  requireBranchInsight,
  validate(rangeSchema, 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const data = await dash.getAgentDetail(
      scopeFor(req.user, p.branch),
      dash.resolveRange(p),
      req.params.id,
    );
    if (!data) throw notFound('No such agent in your branch');
    res.json({ success: true, data });
  }),
);

router.get(
  '/sources',
  requireBranchInsight,
  validate(rangeSchema, 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const data = await dash.getSourceBreakdown(scopeFor(req.user, p.branch), dash.resolveRange(p));
    res.json({ success: true, data });
  }),
);

/*
  Whether the feedback loop to Meta is actually closed.

  The media buyer's whole case for a campaign now depends on events this
  server sends, so the state of that queue is reporting, not plumbing: a
  token that expired on Tuesday means Wednesday's numbers in Ads Manager are
  wrong, and nobody would otherwise know until the campaign had been judged
  on them. Counts and the last error only — no lead, no contact details.
*/
router.get(
  '/meta-feedback',
  requireBranchInsight,
  asyncHandler(async (_req, res) => {
    res.json({ success: true, data: await conversionEventHealth() });
  }),
);

router.get(
  '/team-status',
  requireBranchInsight,
  asyncHandler(async (req, res) => {
    const branchFilter =
      req.user.role === ROLES.ADMIN ? {} : { branch: req.user.branch?._id ?? req.user.branch };
    const data = await dash.getTeamStatus(branchFilter);
    res.json({ success: true, data });
  }),
);

/**
 * The manager's "who is behind" panel.
 *
 * Open to media buyers as well as leaders: they are accountable for the leads
 * they buy, and the first question about a campaign that is not converting is
 * whether anybody called it. The scope still comes from their own role, so a
 * media buyer sees their branch and no other.
 */
router.get(
  '/workload',
  requireBranchInsight,
  validate(rangeSchema.extend({ agent: objectId.optional() }), 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const range = dash.resolveRange(p);
    const data = await dash.getAgentWorkload(scopeFor(req.user, p.branch), range, { agentId: p.agent });
    res.json({ success: true, data });
  }),
);

/** Campaign results, newest period first. */
router.get(
  '/campaigns',
  requireBranchInsight,
  validate(rangeSchema.extend({ network: z.string().trim().max(40).optional() }), 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const range = dash.resolveRange(p);
    const data = await dash.getCampaignPerformance(scopeFor(req.user, p.branch), range, {
      network: p.network,
    });
    res.json({ success: true, data: { ...data, range: { from: range.start, to: range.end } } });
  }),
);

/**
 * One campaign in full.
 *
 * The name travels as a query parameter, not a path segment: campaign names
 * contain slashes, hashes and Arabic punctuation, and encoding them into a
 * path is how a perfectly valid campaign becomes a 404.
 */
router.get(
  '/campaign',
  requireBranchInsight,
  validate(
    rangeSchema.extend({
      campaign: z.string().trim().min(1).max(300),
      network: z.string().trim().max(40).optional(),
    }),
    'query',
  ),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const range = dash.resolveRange(p);
    const data = await dash.getCampaignDetail(scopeFor(req.user, p.branch), range, {
      campaign: p.campaign,
      network: p.network,
    });

    if (!data) throw notFound('No leads from that campaign in this period');

    res.json({ success: true, data: { ...data, range: { from: range.start, to: range.end } } });
  }),
);

export default router;
