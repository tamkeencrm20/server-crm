import { Router } from 'express';
import { z } from 'zod';
import Lead from '../../models/Lead.js';
import { authenticate } from '../../middleware/auth.js';
import { validate, q } from '../../middleware/validate.js';
import { leadScopeFilter } from '../../middleware/scope.js';
import { asyncHandler, notFound, badRequest } from '../../utils/errors.js';
import { normalizePhone } from '../../utils/phone.js';
import { boundary } from '../../utils/day.js';
import { LEAD_STATUS } from '../../config/constants.js';

/**
 * One person, however many times they enrolled.
 *
 * A trainee who takes a diploma in Ajman and another in Dubai was two
 * unrelated rows. Nobody could answer "what has this person taken from us"
 * without searching the name twice — so a returning customer looked like a
 * stranger.
 *
 * The person is not a table. Their phone number is the identity: it is what
 * the de-duplication has always keyed on, it survives a name spelled three
 * ways, and it needs no migration of records already in the database. Each
 * registration stays the lead it already was.
 */
const router = Router();
router.use(authenticate);

/** Everything a caller is allowed to see, by the same rules as the lead list. */
const scope = (user) => ({ ...leadScopeFilter(user), isDuplicate: false });

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

const listSchema = z.object({
  search: z.string().trim().max(120).optional(),
  branch: z.string().trim().optional(),
  from: z.string().trim().min(1).optional(),
  to: z.string().trim().min(1).optional(),
  // Only people who enrolled at least once, for revenue reporting.
  enrolledOnly: z.enum(['true', 'false']).optional(),
  sort: z.enum(['recent', 'registrations']).default('recent'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

router.get(
  '/',
  validate(listSchema, 'query'),
  asyncHandler(async (req, res) => {
    const p = q(req);
    const match = scope(req.user);

    if (p.branch) match.branch = p.branch;
    if (p.from || p.to) {
      match.createdAt = {};
      if (p.from) match.createdAt.$gte = boundary(p.from, 'start');
      if (p.to) match.createdAt.$lte = boundary(p.to, 'end');
    }
    if (p.enrolledOnly === 'true') match.status = LEAD_STATUS.ENROLLED;
    if (p.search) {
      const needle = p.search.trim();
      const asPhone = normalizePhone(needle);
      match.$or = [
        { fullName: { $regex: needle, $options: 'i' } },
        ...(asPhone ? [{ phone: { $regex: asPhone } }] : []),
      ];
    }

    // Grouped on the number, because that is the identity. A person is only
    // ever one row here however many times they came back.
    const sortStage = {
      recent: { lastActivityAt: -1 },
      registrations: { registrations: -1 },
      paid: { paid: -1 },
    }[p.sort];

    const pipeline = [
      { $match: { ...match, phone: { $nin: [null, ''] } } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: '$phone',
          // The most recent spelling of the name, not the first: people
          // correct their own details, and the correction is the better one.
          fullName: { $first: '$fullName' },
          email: { $first: '$email' },
          registrations: { $sum: 1 },
          enrolled: { $sum: { $cond: [{ $eq: ['$status', LEAD_STATUS.ENROLLED] }, 1, 0] } },
          branches: { $addToSet: '$branch' },
          courses: { $addToSet: '$courseRaw' },
          firstSeenAt: { $min: '$createdAt' },
          lastActivityAt: { $max: '$lastActivityAt' },
        },
      },
      { $sort: sortStage },
      {
        $facet: {
          rows: [{ $skip: (p.page - 1) * p.limit }, { $limit: p.limit }],
          total: [{ $count: 'n' }],
        },
      },
    ];

    const [out] = await Lead.aggregate(pipeline);
    const rows = out?.rows ?? [];
    const total = out?.total?.[0]?.n ?? 0;

    // `branches` is built by the pipeline, not a path on the schema, so the
    // model has to be named — without it mongoose has nothing to resolve the
    // ids against and quietly leaves them as they are.
    await Lead.populate(rows, { path: 'branches', model: 'Branch', select: 'name code' });

    res.json({
      success: true,
      data: rows.map((r) => ({
        phone: r._id,
        fullName: r.fullName,
        email: r.email,
        registrations: r.registrations,
        enrolled: r.enrolled,
        branches: r.branches.filter(Boolean),
        courses: r.courses.filter(Boolean),
        firstSeenAt: r.firstSeenAt,
        lastActivityAt: r.lastActivityAt,
      })),
      // `pagination`, as every other list in this API calls it.
      pagination: { page: p.page, limit: p.limit, total, pages: Math.ceil(total / p.limit) },
    });
  }),
);

// ---------------------------------------------------------------------------
// One person's file
// ---------------------------------------------------------------------------

router.get(
  '/:phone',
  asyncHandler(async (req, res) => {
    const phone = normalizePhone(req.params.phone);
    if (!phone) throw badRequest('That is not a phone number');

    const registrations = await Lead.find({ ...scope(req.user), phone })
      .sort({ createdAt: -1 })
      .populate('branch', 'name code')
      .populate('assignedTo', 'name')
      .lean();

    if (registrations.length === 0) throw notFound('No customer with that number');

    res.json({
      success: true,
      data: {
        phone,
        // The newest record wins: a corrected name is a correction.
        fullName: registrations[0].fullName,
        email: registrations.find((r) => r.email)?.email,
        countryRaw: registrations.find((r) => r.countryRaw)?.countryRaw,
        firstSeenAt: registrations[registrations.length - 1].createdAt,
        registrations,
        totals: {
          registrations: registrations.length,
          enrolled: registrations.filter((r) => r.status === LEAD_STATUS.ENROLLED).length,
          diplomas: [...new Set(registrations.map((r) => r.courseRaw).filter(Boolean))].length,
        },
      },
    });
  }),
);

export default router;
