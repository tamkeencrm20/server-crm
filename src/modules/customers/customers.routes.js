import { Router } from 'express';
import { z } from 'zod';
import Lead from '../../models/Lead.js';
import Payment, { PAYMENT_METHOD_VALUES } from '../../models/Payment.js';
import { authenticate } from '../../middleware/auth.js';
import { validate, q } from '../../middleware/validate.js';
import { leadScopeFilter } from '../../middleware/scope.js';
import { asyncHandler, notFound, forbidden, badRequest } from '../../utils/errors.js';
import { normalizePhone } from '../../utils/phone.js';
import { boundary } from '../../utils/day.js';
import { ROLES, LEAD_STATUS, DEFAULT_CURRENCY } from '../../config/constants.js';

/**
 * One person, however many times they enrolled.
 *
 * A trainee who takes a diploma in Ajman and another in Dubai was two
 * unrelated rows. Nobody could answer "what has this person taken from us,
 * and what have they paid" without searching the name twice and adding it up
 * by hand — so a returning customer looked like a stranger, and revenue per
 * customer could not be reported at all.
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
  sort: z.enum(['recent', 'registrations', 'paid']).default('recent'),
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
          value: { $sum: { $ifNull: ['$dealValue', 0] } },
          firstSeenAt: { $min: '$createdAt' },
          lastActivityAt: { $max: '$lastActivityAt' },
        },
      },
      {
        $lookup: {
          from: 'payments',
          localField: '_id',
          foreignField: 'phone',
          as: 'payments',
        },
      },
      { $addFields: { paid: { $sum: '$payments.amount' } } },
      { $project: { payments: 0 } },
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
        value: r.value,
        paid: r.paid,
        outstanding: r.value - r.paid,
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

    // Payments are read on the number, not per registration, so money against
    // a registration the caller cannot see still counts in the totals without
    // the registration itself being disclosed.
    const payments = await Payment.find({ phone })
      .sort({ paidAt: -1 })
      .populate('branch', 'name code')
      .populate('recordedBy', 'name')
      .lean();

    const value = registrations.reduce((sum, r) => sum + (r.dealValue ?? 0), 0);
    const paid = payments.reduce((sum, p) => sum + p.amount, 0);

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
        payments,
        totals: {
          registrations: registrations.length,
          enrolled: registrations.filter((r) => r.status === LEAD_STATUS.ENROLLED).length,
          value,
          paid,
          outstanding: value - paid,
          currency: registrations[0].currency ?? DEFAULT_CURRENCY,
        },
      },
    });
  }),
);

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

const paymentSchema = z.object({
  lead: z.string().trim().min(1),
  amount: z.coerce.number().refine((n) => n !== 0, 'A payment of zero is not a payment'),
  currency: z.string().trim().length(3).optional(),
  method: z.enum(PAYMENT_METHOD_VALUES).optional(),
  paidAt: z.coerce.date().optional(),
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(2000).optional(),
});

router.post(
  '/payments',
  validate(paymentSchema),
  asyncHandler(async (req, res) => {
    // A media buyer reads the pipeline; they do not take money for it.
    if (req.user.role === ROLES.MEDIA_BUYER) {
      throw forbidden('Your role can view payments but not record them', { code: 'READ_ONLY_ROLE' });
    }

    const lead = await Lead.findOne({ _id: req.body.lead, ...leadScopeFilter(req.user) }).lean();
    if (!lead) throw notFound('No such registration, or it is not yours to bill');
    if (!lead.phone) throw badRequest('That registration has no phone number to bill against');

    const payment = await Payment.create({
      ...req.body,
      phone: lead.phone,
      branch: lead.branch,
      recordedBy: req.user._id,
    });

    res.status(201).json({ success: true, data: payment });
  }),
);

router.delete(
  '/payments/:id',
  asyncHandler(async (req, res) => {
    // Deleting money is an administrative act. Anyone else corrects a wrong
    // amount by entering the opposite one, which leaves both in the history
    // instead of quietly rewriting what was taken.
    if (req.user.role !== ROLES.ADMIN) {
      throw forbidden('Only an admin can delete a payment — record a refund instead');
    }
    const gone = await Payment.findByIdAndDelete(req.params.id);
    if (!gone) throw notFound('No such payment');
    res.json({ success: true, data: { _id: gone._id } });
  }),
);

export default router;
