/**
 * Bulk import of an existing customer list from a spreadsheet.
 *
 * The file itself is parsed in the browser — the server receives plain rows.
 * That keeps multipart handling out of the API, lets the person map columns and
 * see a preview before anything is written, and means a malformed workbook
 * fails on their screen instead of in a request handler.
 *
 * Who ends up owning the imported leads depends on who uploaded them, which is
 * the whole point of the feature:
 *
 *   admin        -> spread across the chosen branch's team by the normal engine
 *   media_buyer  -> into their own branch, then spread the same way
 *   agent        -> kept for themselves, never handed to anyone else
 */
import mongoose from 'mongoose';
import Branch from '../models/Branch.js';
import User from '../models/User.js';
import Assignment from '../models/Assignment.js';
import Activity from '../models/Activity.js';
import { ROLES, LEAD_SOURCE, LEAD_STATUS, IMPORT_ROW_STATUS, IMPORT_MAX_ROWS, ACTIVITY_TYPE } from '../config/constants.js';
import { normalizePhone } from '../utils/phone.js';
import { FIELD_ALIASES, normalizeKey, readFieldByAliases } from './leadFields.js';
import { intakeLead } from './lead.service.js';
import { badRequest, forbidden } from '../utils/errors.js';
import { notifyLeadsImported } from './notification.service.js';
import logger from '../utils/logger.js';

/** Extra columns a past-customer export tends to carry, beyond the ad-form set. */
const IMPORT_ALIASES = Object.freeze({
  ...FIELD_ALIASES,
  note: ['note', 'notes', 'comment', 'remarks', 'ملاحظة', 'ملاحظات', 'تعليق'],
  status: ['status', 'stage', 'حالة', 'الحالة', 'المرحلة'],
  dealValue: ['value', 'amount', 'price', 'paid', 'قيمة', 'المبلغ', 'السعر', 'مدفوع'],
  /*
    "تاريخ التسجيل" used to live here as well as under registeredAt. A header
    cannot mean two things, and of the two this is the weaker claim: a column
    headed "registration date" in a past-customer export is the date the
    person registered, not the date the row was written.
  */
  createdAt: ['date', 'created', 'signup', 'تاريخ', 'التاريخ'],

  /** The programme the person actually signed up for. */
  enrolledCourse: [
    'enrolled course', 'enrolled program', 'enrolled programme', 'registered course',
    'registered program', 'registered programme', 'enrolment', 'enrollment',
    'البرنامج المسجل', 'البرنامج المسجل به', 'برنامج التسجيل',
    'الدورة المسجلة', 'الدورة المسجل بها', 'التسجيل',
  ],

  dateOfBirth: [
    'date of birth', 'birth date', 'birthdate', 'dob', 'birthday',
    'تاريخ الميلاد', 'الميلاد', 'تاريخ ميلاد', 'تاريخ الميلاد الهجري',
  ],

  /** Which emirate the person lives in. Never routes — see branchRaw. */
  emirate: [
    'emirate', 'the emirate',
    'الامارة', 'الإمارة', 'امارة', 'إمارة', 'اي امارة', 'أي إمارة', 'الإماره', 'الاماره',
  ],

  /** When the person first got in touch with the centre. */
  firstContact: [
    'first contact', 'first contact date', 'date of first contact', 'contacted on',
    'تاريخ اول تواصل', 'تاريخ أول تواصل', 'اول تواصل', 'أول تواصل', 'تاريخ التواصل',
  ],

  /** When they registered. A row carrying one is a registration. */
  registeredAt: [
    'registration date', 'date of registration', 'enrolment date', 'enrollment date',
    'registered on', 'تاريخ التسجيل', 'تاريخ الاشتراك', 'تاريخ التسجيل بالدورة',
  ],
});

/**
 * Read a date out of a spreadsheet cell.
 *
 * Sheets hand over three different things for the same column: a real Date
 * when the cell was formatted as one, Excel's day number when it was not, and
 * free text when somebody typed it. All three have to survive, and anything
 * that is not a date at all has to come back as undefined rather than as
 * 1970 — a wrong date on a customer file is worse than no date.
 */
function readDate(value) {
  if (value == null || value === '') return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;

  const text = String(value).trim();
  if (!text) return undefined;

  /*
    Excel's serial day number: days since 1899-12-30. Only accepted in the
    range a human date falls in, so an id column that happens to be numeric
    does not become a birthday.
  */
  if (/^\d{1,5}(\.\d+)?$/.test(text)) {
    const serial = Number(text);
    if (serial > 1 && serial < 60000) {
      const ms = Math.round((serial - 25569) * 86400 * 1000);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? undefined : d;
    }
    return undefined;
  }

  // Day-first, the way the Gulf writes dates: 03/04/2026 is 3 April.
  const dmy = text.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    const parsed = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * Normalise one spreadsheet row into the alias-matched shape the mapper reads.
 *
 * Folded with normalizeKey, the same function the aliases are folded with.
 *
 * This used to lowercase and trim and nothing else, while every alias went
 * through the full fold — so a header had to agree with an alias on hamzas,
 * separators and diacritics to be found at all. A column headed "الإمارة"
 * could never match the alias "الامارة", because the alias was folded to the
 * plain alef and the header was not. Several Arabic columns were only being
 * read at all because some shorter alias happened to be a substring of them.
 */
function normaliseRow(row) {
  const flat = {};
  for (const [k, v] of Object.entries(row ?? {})) {
    const key = normalizeKey(k);
    if (!key) continue;
    flat[key] = v == null ? '' : String(v).trim();
  }
  return flat;
}

/**
 * Decide which branch an import lands in, and whether the leads get
 * distributed or pinned to the uploader.
 *
 * @param {object}  user            the uploader
 * @param {string}  requestedBranch branch id from the request, admins only
 * @param {boolean} [distribute=false] hand the rows straight to agents
 * @returns {Promise<{branchId: mongoose.Types.ObjectId, assignTo: ?object, autoAssign: boolean}>}
 */
export async function resolveImportTarget(user, requestedBranch, distribute = false) {
  // An agent's import is their own book of business; it never enters the pool.
  if (user.role === ROLES.AGENT) {
    const own = user.branch?._id ?? user.branch;
    if (!own) throw forbidden('Your account is not attached to a branch, ask your team leader');
    return { branchId: own, assignTo: user._id, autoAssign: false };
  }

  if (user.role === ROLES.ADMIN) {
    if (!requestedBranch) throw badRequest('Choose the branch these leads belong to');
    if (!mongoose.isValidObjectId(requestedBranch)) throw badRequest('That branch id is not valid');

    const branch = await Branch.findById(requestedBranch).select('_id isActive');
    if (!branch) throw badRequest('That branch does not exist');
    if (!branch.isActive) throw badRequest('That branch is deactivated');

    return { branchId: branch._id, assignTo: null, autoAssign: distribute };
  }

  // Team leader and media buyer: their own branch, no choice offered.
  const own = user.branch?._id ?? user.branch;
  if (!own) throw forbidden('Your account is not attached to a branch');
  if (requestedBranch && String(requestedBranch) !== String(own)) {
    throw forbidden('You can only import into your own branch');
  }
  return { branchId: own, assignTo: null, autoAssign: distribute };
}

/**
 * Validate and import a batch of rows.
 *
 * Rows are processed one at a time rather than in a bulk write: each one goes
 * through the same intake path as a lead arriving from an ad, so duplicate
 * detection, the assignment audit row, and the activity timeline all behave
 * identically no matter where a lead came from.
 *
 * @param {object[]} rows
 * @param {object}   options
 * @param {object}   options.user      the uploader
 * @param {string}   [options.branch]  branch id, admins only
 * @param {boolean}  [options.dryRun]  validate and report without writing
 * @returns {Promise<object>} per-row outcomes plus a summary
 */
export async function importLeads(
  rows,
  { user, branch: requestedBranch, dryRun = false, distribute = false, source } = {},
) {
  if (!Array.isArray(rows) || rows.length === 0) throw badRequest('The sheet has no rows');
  if (rows.length > IMPORT_MAX_ROWS) {
    throw badRequest(`That sheet has ${rows.length} rows; split it into files of ${IMPORT_MAX_ROWS} or fewer`);
  }

  const target = await resolveImportTarget(user, requestedBranch, distribute);

  /*
    Where these people actually came from, and whether they are an old list.

    "Imported" was the only answer the system had, which made it useless for
    the one question it gets asked: which channel produced this enrolment.
    A sheet exported from the old CRM, a stack of walk-in cards and a list
    bought from an exhibition are three different things, and reporting them
    as one meant the walk-ins at reception never appeared in any channel
    figure at all.

    Picking a real source does not make a sheet fresh. Age and origin are
    different facts: a spreadsheet of last year's walk-ins is still a
    backlog. Only `distribute` — the uploader saying these are ready to be
    rung now — takes a batch out of the imported list.
  */
  const leadSource = source ?? LEAD_SOURCE.IMPORT;
  const isCold = !distribute;

  // Phone numbers repeated inside the same file, so a sheet that lists someone
  // twice reports the second one rather than racing itself through intake.
  const seen = new Set();
  const results = [];
  const summary = { total: rows.length, created: 0, duplicate: 0, invalid: 0 };

  // Tallied as we go so the counters move in one write per agent rather than
  // one per row, and so each agent gets a single summary notification.
  const assignedCounts = new Map();
  const selfAssigned = [];

  for (let i = 0; i < rows.length; i += 1) {
    // Row 1 is the header in every spreadsheet tool, so data starts at 2.
    const rowNumber = i + 2;
    const flat = normaliseRow(rows[i]);

    const fullName = readFieldByAliases(flat, IMPORT_ALIASES.fullName);
    const rawPhone = readFieldByAliases(flat, IMPORT_ALIASES.phone);
    const phone = normalizePhone(rawPhone);

    if (!fullName || fullName.length < 2) {
      results.push({ row: rowNumber, status: IMPORT_ROW_STATUS.INVALID, reason: 'Missing a name' });
      summary.invalid += 1;
      continue;
    }
    if (!phone || phone.length < 8) {
      results.push({ row: rowNumber, status: IMPORT_ROW_STATUS.INVALID, reason: 'Missing or unreadable phone number', name: fullName });
      summary.invalid += 1;
      continue;
    }
    if (seen.has(phone)) {
      results.push({ row: rowNumber, status: IMPORT_ROW_STATUS.DUPLICATE, reason: 'Repeated earlier in this same file', name: fullName });
      summary.duplicate += 1;
      continue;
    }
    seen.add(phone);

    const courseRaw = readFieldByAliases(flat, IMPORT_ALIASES.course);
    const email = readFieldByAliases(flat, IMPORT_ALIASES.email);
    const note = readFieldByAliases(flat, IMPORT_ALIASES.note);

    /*
      The rest of a past-customer file.

      A centre's own export carries far more than a name and a number: which
      programme brought the person in, which one they ended up on, when they
      first rang, when they registered, their emirate and their date of birth.
      All of it used to be dropped on the floor, and the agent opening the lead
      saw a bare name with no idea the person had already been a customer.
    */
    const enrolledCourse = readFieldByAliases(flat, IMPORT_ALIASES.enrolledCourse);
    const emirate = readFieldByAliases(flat, IMPORT_ALIASES.emirate);
    const dateOfBirth = readDate(readFieldByAliases(flat, IMPORT_ALIASES.dateOfBirth));
    const firstContactedAt = readDate(readFieldByAliases(flat, IMPORT_ALIASES.firstContact));
    const registeredAt = readDate(readFieldByAliases(flat, IMPORT_ALIASES.registeredAt));

    /*
      A row with a registration date is a registration.

      Left as `new`, the enrolment would sit on the record as a date nobody
      counts: it would be missing from the enrolment figures, from the course
      breakdown and from the customer file's registration count, which is the
      whole reason the column was asked for. The date is the centre's own
      record of what happened, so the row is created as what it already is.
    */
    const alreadyEnrolled = Boolean(registeredAt);

    if (dryRun) {
      results.push({ row: rowNumber, status: IMPORT_ROW_STATUS.CREATED, name: fullName, phone });
      summary.created += 1;
      continue;
    }

    try {
      const { lead, duplicate, assignment } = await intakeLead(
        {
          fullName,
          phone,
          email: email || undefined,
          courseRaw: courseRaw || undefined,
          enrolledCourse: enrolledCourse || undefined,
          dateOfBirth,
          // The emirate the person gave, kept where every other
          // customer-supplied place name is kept. It is read, never routed:
          // the branch is the uploader's to choose.
          branchRaw: emirate || undefined,
          firstContactedAt,
          // Someone already contacted is not waiting at zero attempts. The
          // follow-up reports read this, not the date.
          ...(firstContactedAt ? { contactAttempts: 1 } : {}),
          ...(alreadyEnrolled ? { status: LEAD_STATUS.ENROLLED, enrolledAt: registeredAt } : {}),
          branch: target.branchId,
          source: leadSource,
          // A spreadsheet is an old list unless the uploader says these are
          // ready to ring now, so it waits in the imported list where it can
          // be worked without burying the leads arriving today.
          isCold,
          // An agent's own upload is stamped with their ownership here rather
          // than run through the distribution engine, so it never enters the
          // rotation and never lands on a colleague.
          ...(target.assignTo ? { assignedTo: target.assignTo, assignedAt: new Date() } : {}),
        },
        {
          autoAssign: target.autoAssign,
          createdBy: user._id,
          // One summary per agent goes out at the end instead.
          notify: false,
        },
      );

      if (duplicate) {
        // Say who has it. A row marked only "duplicate" tells the uploader
        // nothing they can act on; the owner's name turns it into a decision.
        const owner = lead.assignedTo
          ? await User.findById(lead.assignedTo).select('name').lean()
          : null;
        results.push({
          row: rowNumber,
          status: IMPORT_ROW_STATUS.DUPLICATE,
          // Kept verbatim: the browser maps this exact string to a translated
          // label. The owner travels beside it rather than inside it.
          reason: 'Already in the CRM',
          name: fullName,
          leadId: lead._id,
          assignedToName: owner?.name ?? null,
        });
        summary.duplicate += 1;
      } else {
        // The note column becomes a real timeline entry; Lead has no note field.
        if (note) {
          await Activity.log({
            lead: lead._id,
            branch: lead.branch,
            actor: user._id,
            type: ACTIVITY_TYPE.NOTE,
            note,
          });
        }

        const ownerId = assignment?.agent?._id ?? target.assignTo ?? null;
        if (ownerId) {
          const key = String(ownerId);
          assignedCounts.set(key, (assignedCounts.get(key) ?? 0) + 1);
          // The distribution engine writes its own audit row; a self-import has
          // none, so record one here to keep every lead's ownership traceable.
          if (!assignment?.assigned) {
            selfAssigned.push({
              lead: lead._id,
              branch: lead.branch,
              assignedTo: ownerId,
              assignedBy: user._id,
              strategy: 'manual',
              eligibleCount: 1,
              reason: `Imported from a spreadsheet by ${user.name}`,
              succeeded: true,
            });
          }
        }

        results.push({
          row: rowNumber,
          status: IMPORT_ROW_STATUS.CREATED,
          name: fullName,
          leadId: lead._id,
          assignedTo: assignment?.agent?.name ?? (target.assignTo ? user.name : null),
        });
        summary.created += 1;
      }
    } catch (err) {
      logger.error(`Import row ${rowNumber} failed`, err);
      results.push({ row: rowNumber, status: IMPORT_ROW_STATUS.INVALID, reason: err.message ?? 'Could not be saved', name: fullName });
      summary.invalid += 1;
    }
  }

  if (!dryRun) await settleOwnership({ assignedCounts, selfAssigned, uploader: user });

  logger.info(
    `Import by ${user.email}: ${summary.created} created, ${summary.duplicate} duplicate, ${summary.invalid} invalid` +
      (dryRun ? ' (dry run)' : ''),
  );

  return { summary, results, dryRun, branch: target.branchId, keptByUploader: !target.autoAssign };
}

/**
 * Close the books on an import: write the audit rows the distribution engine
 * did not, move each owner's counters once, and send one notification each.
 */
async function settleOwnership({ assignedCounts, selfAssigned, uploader }) {
  if (selfAssigned.length > 0) await Assignment.insertMany(selfAssigned, { ordered: false });

  await Promise.all(
    [...assignedCounts.entries()].map(async ([agentId, count]) => {
      // Leads auto-assigned by the engine already had their counters moved;
      // only the self-assigned ones still need it.
      const selfCount = selfAssigned.filter((a) => String(a.assignedTo) === agentId).length;
      if (selfCount > 0) {
        await User.updateOne(
          { _id: agentId },
          { $inc: { openLeadsCount: selfCount, totalLeadsCount: selfCount }, $set: { lastAssignedAt: new Date() } },
        );
      }
      // Uploaders do not need telling about the file they just uploaded.
      if (String(agentId) !== String(uploader._id)) {
        await notifyLeadsImported(agentId, count, uploader.name);
      }
    }),
  );
}

export const _testing = { normaliseRow, IMPORT_ALIASES };
