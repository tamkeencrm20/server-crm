import { Router } from 'express';
import { z } from 'zod';
import User from '../../models/User.js';
import Lead from '../../models/Lead.js';
import Device from '../../models/Device.js';
import Notification from '../../models/Notification.js';
import RefreshToken from '../../models/RefreshToken.js';
import {
  authenticate,
  requireAdmin,
  requireLeader,
  requireTeamManager,
} from '../../middleware/auth.js';
import { validate, q } from '../../middleware/validate.js';
import { userScopeFilter } from '../../middleware/scope.js';
import { ROLES, ROLE_VALUES, BRANCH_BOUND_ROLES } from '../../config/constants.js';
import { asyncHandler, notFound, forbidden, badRequest } from '../../utils/errors.js';
import logger from '../../utils/logger.js';
import { revokeAllSessions } from '../auth/auth.service.js';
import { recalculateAgentLoads } from '../../services/distribution.service.js';

const router = Router();
router.use(authenticate);

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');

const listQuerySchema = z.object({
  role: z.enum(ROLE_VALUES).optional(),
  branch: objectId.optional(),
  isActive: z.enum(['true', 'false']).optional(),
  isAvailable: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const createSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  phone: z.string().trim().optional(),
  role: z.enum(ROLE_VALUES),
  branch: objectId.optional(),
  dailyLeadCap: z.coerce.number().int().min(0).default(0),
  locale: z.enum(['ar', 'en']).default('ar'),
});

const updateSchema = createSchema
  .omit({ password: true })
  .partial()
  .extend({
    isActive: z.boolean().optional(),
    isAvailable: z.boolean().optional(),
  });

/** Roles each non-admin may create and manage, inside their own branch. */
const MANAGEABLE_ROLES = Object.freeze({
  // The administration asked for this explicitly: the media buyer staffs the
  // sales side of the branch.
  [ROLES.MEDIA_BUYER]: [ROLES.AGENT],
});

/**
 * Whether `actor` may touch this existing account.
 *
 * Checked by exact role rather than by rank. A media buyer sits below a team
 * leader in ROLE_RANK and may still create one, so rank would give the wrong
 * answer in both directions; and nobody but an admin may touch an admin or
 * another media buyer, which keeps the two people who could hand out
 * privileges from quietly promoting each other.
 */
function assertCanManage(actor, target) {
  if (actor.role === ROLES.ADMIN) return;

  const allowed = MANAGEABLE_ROLES[actor.role];
  if (!allowed) throw forbidden('You cannot manage other users');

  if (String(target._id) === String(actor._id)) {
    throw forbidden('You cannot manage your own account from here');
  }
  if (!allowed.includes(target.role)) {
    throw forbidden(`You can only manage: ${allowed.join(', ')}`);
  }

  const own = String(actor.branch?._id ?? actor.branch);
  if (String(target.branch) !== own) throw forbidden('This user belongs to another branch');
}

/**
 * Whether `actor` may create an account with these fields, and force the
 * branch to their own.
 *
 * The branch is overwritten rather than validated: a request naming someone
 * else's branch is far more likely to be a stale form than an attack, and
 * either way the only branch a non-admin may staff is their own.
 */
function assertCanCreate(actor, fields) {
  if (actor.role === ROLES.ADMIN) return;

  const allowed = MANAGEABLE_ROLES[actor.role];
  if (!allowed) throw forbidden('You cannot create users');
  if (!allowed.includes(fields.role)) {
    throw forbidden(`You can only create: ${allowed.join(', ')}`);
  }

  const own = actor.branch?._id ?? actor.branch;
  if (!own) throw forbidden('Your account is not attached to a branch');
  fields.branch = String(own);
}

// --- List ------------------------------------------------------------------

router.get(
  '/',
  validate(listQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const { role, branch, isActive, isAvailable, search, page, limit } = q(req);

    const scope = userScopeFilter(req.user);
    const filter = { ...scope };

    // A requested role still has to satisfy the scope's own role rule, so the
    // two are combined. Assigning straight to filter.role would let
    // `?role=media_buyer` overwrite a team leader's scope and reveal exactly
    // the people that scope exists to hide.
    if (role) filter.role = scope.role ? { $eq: role, ...scope.role } : role;
    if (branch && req.user.role === ROLES.ADMIN) filter.branch = branch;
    if (isActive) filter.isActive = isActive === 'true';
    if (isAvailable) filter.isAvailable = isAvailable === 'true';
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
      ];
    }

    const [items, total] = await Promise.all([
      User.find(filter)
        .populate('branch', 'code name')
        .sort({ name: 1 })
        .skip((page - 1) * limit)
        .limit(limit),
      User.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  }),
);

/** Agents available to receive a lead — used by the reassignment dropdown. */
router.get(
  '/assignable',
  requireLeader,
  asyncHandler(async (req, res) => {
    const branch =
      req.user.role === ROLES.ADMIN ? req.query.branch : String(req.user.branch?._id ?? req.user.branch);
    if (!branch) throw badRequest('A branch is required');

    const agents = await User.find({ role: ROLES.AGENT, branch, isActive: true })
      .select('name email isAvailable openLeadsCount dailyLeadCap')
      .sort({ name: 1 });

    res.json({ success: true, data: agents });
  }),
);

// --- Read ------------------------------------------------------------------

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const filter = { _id: req.params.id, ...userScopeFilter(req.user) };
    const user = await User.findOne(filter).populate('branch', 'code name');
    if (!user) throw notFound('User not found');
    res.json({ success: true, data: user });
  }),
);

// --- Create ----------------------------------------------------------------

router.post(
  '/',
  requireTeamManager,
  validate(createSchema),
  asyncHandler(async (req, res) => {
    const { password, ...fields } = req.body;

    assertCanCreate(req.user, fields);

    if (BRANCH_BOUND_ROLES.includes(fields.role) && !fields.branch) {
      throw badRequest('A branch is required for every role except admin');
    }
    if (fields.role === ROLES.ADMIN) delete fields.branch;

    const user = new User(fields);
    await user.setPassword(password);
    await user.save();

    res.status(201).json({ success: true, data: user.toJSON() });
  }),
);

// --- Update ----------------------------------------------------------------

router.patch(
  '/:id',
  requireTeamManager,
  validate(updateSchema),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw notFound('User not found');
    assertCanManage(req.user, user);

    // Only an admin may change roles or move someone between branches.
    if (req.user.role !== ROLES.ADMIN) {
      delete req.body.role;
      delete req.body.branch;
    }

    Object.assign(user, req.body);
    await user.save();

    // A deactivated account must not keep a live session.
    if (req.body.isActive === false) await revokeAllSessions(user._id);

    res.json({ success: true, data: user.toJSON() });
  }),
);

/** An agent flipping their own on-shift switch. */
router.patch(
  '/me/availability',
  validate(z.object({ isAvailable: z.boolean() })),
  asyncHandler(async (req, res) => {
    req.user.isAvailable = req.body.isAvailable;
    await req.user.save();
    res.json({ success: true, data: { isAvailable: req.user.isAvailable } });
  }),
);

// --- Reset password --------------------------------------------------------

router.post(
  '/:id/reset-password',
  requireTeamManager,
  validate(z.object({ newPassword: z.string().min(8) })),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id).select('+passwordHash');
    if (!user) throw notFound('User not found');
    assertCanManage(req.user, user);

    await user.setPassword(req.body.newPassword);
    await user.save();
    await revokeAllSessions(user._id);

    res.json({ success: true, data: { message: 'Password reset, the user must sign in again' } });
  }),
);

// --- Maintenance -----------------------------------------------------------

/** Repair the denormalised open-lead counters. */
router.post(
  '/recalculate-loads',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const result = await recalculateAgentLoads();
    res.json({ success: true, data: result });
  }),
);

// ---------------------------------------------------------------------------
// One-off: the accounts left behind when the team leader rank was removed
// ---------------------------------------------------------------------------

/**
 * The centre no longer has a rank between a branch and the administration,
 * so `team_leader` is gone from the role list. Accounts already carrying it
 * are not: they were written when the role existed and nothing goes back for
 * them on its own, which would leave people holding a role the CRM no longer
 * understands.
 *
 * Here rather than in a script because reaching a deployed database from a
 * laptop means holding its password, and an admin is already signed in.
 *
 * Deliberately named by the literal string and not by a constant: the
 * constant is what was just deleted, and writing it back to satisfy this
 * would put the role within reach again.
 */
const RETIRED_ROLE = 'team_leader';

/** Whatever still points at a user and would be left pointing at nothing. */
async function belongingsOf(id) {
  const [leads, devices] = await Promise.all([
    Lead.countDocuments({ assignedTo: id }),
    Device.countDocuments({ user: id }),
  ]);
  return { leads, devices };
}

router.get(
  '/maintenance/retired-leaders',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const found = await User.find({ role: RETIRED_ROLE })
      .select('name email branch')
      .populate('branch', 'name code')
      .lean();

    const rows = await Promise.all(
      found.map(async (u) => ({ ...u, ...(await belongingsOf(u._id)) })),
    );

    res.json({
      success: true,
      data: {
        count: rows.length,
        // An account still holding leads is not safe to delete: the leads
        // would point at nobody, which takes them off every list at once and
        // leaves no one able to find them again.
        blocked: rows.filter((r) => r.leads > 0).length,
        users: rows,
      },
    });
  }),
);

router.post(
  '/maintenance/retired-leaders/remove',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const found = await User.find({ role: RETIRED_ROLE }).select('name email').lean();

    const removable = [];
    const kept = [];
    for (const u of found) {
      // eslint-disable-next-line no-await-in-loop
      const held = await belongingsOf(u._id);
      if (held.leads > 0) kept.push({ name: u.name, email: u.email, leads: held.leads });
      else removable.push(u._id);
    }

    if (removable.length) {
      await Promise.all([
        User.deleteMany({ _id: { $in: removable } }),
        // Their sessions and push registrations go with them; anything
        // historical (who logged a call, who reassigned a lead) is left
        // alone, because deleting it would rewrite what happened.
        RefreshToken.deleteMany({ user: { $in: removable } }),
        Device.deleteMany({ user: { $in: removable } }),
        Notification.deleteMany({ user: { $in: removable } }),
      ]);
      logger.info(`Removed ${removable.length} account(s) left on the retired team leader role`);
    }

    res.json({ success: true, data: { removed: removable.length, kept } });
  }),
);

export default router;
