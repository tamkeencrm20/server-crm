/**
 * Turning an ad platform's answer list into a Tamkeen lead.
 *
 * Meta, TikTok and Snapchat all deliver the same shape underneath: a list of
 * question/answer pairs whose keys are whatever the marketer typed into the
 * form builder. Rather than a per-platform mapping table that has to be
 * maintained every time someone edits a campaign, the keys are matched against
 * an alias list in both Arabic and English. One form asking `الدورة` and
 * another asking `course` both land in the same field with no configuration.
 */
import Branch from '../models/Branch.js';
import logger from '../utils/logger.js';
import { toWesternDigits } from '../utils/phone.js';

/**
 * Field names reach us in whatever shape the marketer typed into the form
 * builder, and the platforms slugify them differently: Meta turns the question
 * "رقم الهاتف" into the field name `رقم_الهاتف`, and "اي برنامج ترغب في
 * الاستفسار عنه؟" keeps its question mark. normalizeKey flattens all of that
 * so one alias list covers every form, in either language, on all three
 * networks — rather than a per-campaign mapping table that goes stale the
 * first time someone edits an ad.
 *
 * @param {string} name
 * @returns {string}
 */
export function normalizeKey(name) {
  return String(name ?? '')
    .toLowerCase()
    // Separators the platforms use between words.
    .replace(/[_\-/\\.]+/g, ' ')
    // Punctuation that carries no meaning here, Arabic question mark included.
    .replace(/[?؟!:;,()[\]{}"'`*#]+/g, ' ')
    // Arabic diacritics and the tatweel stretching character.
    .replace(/[ً-ْـ]/g, '')
    // Spelling variants of the same letter, so "الأسم" matches "الاسم".
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Order matters: earlier aliases win, so the exact field names the platforms
 * generate come first and the loose human phrasings last.
 *
 * A purely ASCII alias is matched on word boundaries, never as a bare
 * substring — otherwise `tel` claims "hotel management course" as a phone
 * number. Arabic aliases fall back to substring matching, which is what they
 * need: `رقم` has to find `رقم الهاتف`.
 */
export const FIELD_ALIASES = Object.freeze({
  fullName: [
    'full name', 'name', 'first name', 'last name',
    'الاسم بالكامل', 'الاسم الكامل', 'الاسم', 'اسم',
  ],
  email: ['email', 'e mail', 'البريد الالكتروني', 'بريد', 'ايميل'],
  phone: [
    'phone number', 'phone', 'mobile number', 'mobile', 'whatsapp', 'tel',
    'رقم الهاتف', 'رقم الجوال', 'رقم الموبايل', 'رقم التواصل', 'هاتف', 'جوال',
    'موبايل', 'واتساب', 'رقم',
  ],
  course: [
    'course', 'program', 'programme', 'training', 'specialization',
    'الدورة', 'دورة', 'البرنامج', 'برنامج', 'تدريب', 'التخصص', 'تخصص',
  ],
  branch: [
    'branch', 'city', 'emirate', 'location',
    'الفرع', 'فرع', 'المدينة', 'مدينة', 'الامارة', 'امارة',
  ],
  company: ['company', 'organization', 'employer', 'جهة العمل', 'جهة', 'شركة'],
  /**
   * Read only so that it never reaches the branch field. The new Ajman form
   * asks "من اي دولة انت/انتِ", and a country is not a branch: answering
   * "السعودية" must not route the lead to a UAE city by accident. It is kept
   * with the raw answers for the agent to read.
   */
  country: ['country', 'nationality', 'الدولة', 'دولة', 'البلد', 'بلد', 'الجنسية'],
});

const ASCII_ONLY = /^[\x20-\x7e]+$/;

/** Compile one alias list into exact keys and partial-match tests. */
function buildMatchers(aliases) {
  return aliases.map((raw) => {
    const alias = normalizeKey(raw);
    return {
      alias,
      test: ASCII_ONLY.test(alias)
        ? (key) => new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(key)
        : (key) => key.includes(alias),
    };
  });
}

/** Pre-compiled matchers for the known fields, built once rather than per lead. */
const ALIAS_MATCHERS = Object.freeze(
  Object.fromEntries(
    Object.entries(FIELD_ALIASES).map(([field, aliases]) => [field, buildMatchers(aliases)]),
  ),
);

/**
 * The testing tools fill answers with a placeholder rather than real data.
 * Those leads must still be stored, so the media buyer can see the plumbing
 * works end to end, but they must never reach an agent's call list.
 *
 * Meta wraps the placeholder in angle brackets — "<test lead: dummy data for
 * phone_number>" — and TikTok sends the identical wording bare: "test lead:
 * dummy data for Availability". The brackets were being required, so TikTok's
 * own end-to-end test lead read as a real enquiry and would have been given to
 * an agent to ring. The phrase is what identifies it; the brackets are
 * decoration.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isTestValue(value) {
  const v = String(value ?? '').trim();
  if (!v) return false;
  return /test\s*lead\s*[::]?\s*dummy\s*data|dummy\s*data\s*for/i.test(v);
}

/**
 * Normalise any platform's answer list into a flat { key: value } map.
 *
 * Accepts the three shapes actually seen in the wild:
 *   Meta      [{ name, values: [...] }]
 *   TikTok    [{ field_name, field_value }] or a plain object
 *   Snapchat  a plain { question: answer } object
 */
export function flattenAnswers(answers) {
  const flat = {};
  if (!answers) return flat;

  if (Array.isArray(answers)) {
    for (const item of answers) {
      if (!item || typeof item !== 'object') continue;
      // `field` is TikTok's name for this: its webhook sends the answers as
      // [{ field: "phone_number", value: "05…" }].
      const key = normalizeKey(
        item.name ?? item.field_name ?? item.field ?? item.question ?? item.key ?? '',
      );
      if (!key) continue;
      const raw = item.values ?? item.field_value ?? item.answer ?? item.value ?? '';
      flat[key] = (Array.isArray(raw) ? raw.join(', ') : String(raw ?? '')).trim();
    }
    return flat;
  }

  if (typeof answers === 'object') {
    for (const [k, v] of Object.entries(answers)) {
      const key = normalizeKey(k);
      if (!key) continue;
      flat[key] = (Array.isArray(v) ? v.join(', ') : String(v ?? '')).trim();
    }
  }

  return flat;
}

/**
 * The same answers, keyed by the question exactly as it was asked.
 *
 * flattenAnswers normalises keys so that matching works, which is right for
 * matching and wrong for reading: "من اي دولة انت/انتِ" comes out as
 * "من اي دولة انت انت", with the slash and the kasra gone. The agent should
 * see the question the person saw, so the display copy keeps the original
 * text and only the matching copy is normalised.
 *
 * @param {any} answers
 * @returns {Record<string,string>}
 */
export function labelledAnswers(answers) {
  const out = {};
  if (!answers) return out;

  const entries = Array.isArray(answers)
    ? answers
        .filter((item) => item && typeof item === 'object')
        .map((item) => [
          String(
            item.name ?? item.field_name ?? item.field ?? item.question ?? item.key ?? '',
          ).trim(),
          item.values ?? item.field_value ?? item.answer ?? item.value ?? '',
        ])
    : Object.entries(answers);

  for (const [label, raw] of entries) {
    if (!label) continue;
    // Underscores are the platform's doing, not the marketer's: Meta turns
    // "رقم الهاتف" into "رقم_الهاتف". Spaces read the way the form did.
    const question = label.replace(/_+/g, ' ').trim();
    out[question] = (Array.isArray(raw) ? raw.join(', ') : String(raw ?? '')).trim();
  }
  return out;
}

/**
 * Read one logical field out of the flat map.
 *
 * Every alias is tried as an exact key before any is tried as a partial one,
 * so an exactly-named `name` field always beats a `company_name` that merely
 * contains it. A key that is present but empty is skipped rather than
 * returned, which is what lets a form carrying both `phone_number` (blank)
 * and `رقم_الهاتف` (filled) still produce a phone number.
 *
 * @param {Record<string,string>} flat
 * @param {string} field  a key of FIELD_ALIASES
 * @returns {string}
 */
export function readField(flat, field) {
  const matchers = ALIAS_MATCHERS[field];
  if (!matchers) throw new Error(`Unknown lead field: ${field}`);
  return matchAliases(flat, matchers);
}

/**
 * The same read, against an alias list the caller supplies.
 *
 * The spreadsheet importer has columns no ad form ever sends — a note, a
 * status, a paid amount — and they deserve the same exact-then-partial,
 * ASCII-word-boundary matching as the rest rather than a second, weaker
 * implementation that behaves differently on the same file.
 *
 * @param {Record<string,string>} flat
 * @param {string[]} aliases
 * @returns {string}
 */
export function readFieldByAliases(flat, aliases) {
  if (!Array.isArray(aliases)) {
    throw new Error('readFieldByAliases expects an array of aliases');
  }
  return matchAliases(flat, buildMatchers(aliases));
}

function matchAliases(flat, matchers) {
  for (const { alias } of matchers) {
    if (flat[alias]) return flat[alias];
  }
  for (const { test } of matchers) {
    for (const key of Object.keys(flat)) {
      if (flat[key] && test(key)) return flat[key];
    }
  }
  return '';
}

/**
 * Best-effort match of a free-text branch answer to a Branch document.
 * Falls back to null, which parks the lead in the unassigned queue rather than
 * guessing wrong and sending it to the wrong city.
 */
export async function resolveBranch(rawBranch) {
  if (!rawBranch) return null;
  const needle = String(rawBranch).trim().toLowerCase();
  if (!needle) return null;

  const branches = await Branch.find({ isActive: true }).select('code name city').lean();
  const matches = branches.filter((b) =>
    [b.code, b.name?.ar, b.name?.en, b.city?.ar, b.city?.en]
      .filter(Boolean)
      .some((label) => {
        const l = String(label).toLowerCase();
        return needle.includes(l) || l.includes(needle);
      }),
  );

  if (matches.length === 1) return matches[0];

  // More than one branch in the same piece of text, and no way to tell which
  // was meant. This used to take whichever Mongo returned first, which is an
  // arbitrary order — so a form named "دورة دبي للتصميم — فرع عجمان" went to
  // one branch or the other by chance, and nothing on the record said so.
  //
  // Nothing is worse here than something wrong: an unassigned lead is picked
  // up by a leader in minutes, while a lead sitting in the wrong branch's
  // list is called by the wrong team and never comes back.
  if (matches.length > 1) {
    logger.warn(
      `"${rawBranch}" matches ${matches.length} branches ` +
        `(${matches.map((b) => b.code).join(', ')}) — leaving it unassigned rather than guessing`,
    );
  }
  return null;
}

/**
 * Read the fields Tamkeen cares about out of a platform answer list, and
 * resolve the branch reference.
 *
 * The course is deliberately *not* resolved against a catalogue. The centre
 * runs a different set of diplomas every term and the names on the ad creative
 * are the names the customer typed into the form; matching them against an
 * internally maintained list meant a new campaign produced leads with no
 * course until someone remembered to add a row. The text from the ad is the
 * course now, verbatim, and the dashboard groups by it.
 *
 * @param {any} answers  platform answer list in any of the supported shapes
 * @returns {Promise<{fullName,phone,email,courseRaw,branchRaw,branch,flat}>}
 */
export async function extractLeadIdentity(answers) {
  const flat = flattenAnswers(answers);

  // A test delivery has placeholders in place of answers. Spotting it here,
  // before anything is validated, is what keeps it from being thrown away as
  // a malformed lead.
  const isTest = Object.values(flat).some(isTestValue);
  const real = (value) => (isTestValue(value) ? '' : value);

  const fullName = real(readField(flat, 'fullName'));
  const phone = real(readField(flat, 'phone'));
  const email = real(readField(flat, 'email'));
  const courseRaw = real(readField(flat, 'course'));
  const branchRaw = real(readField(flat, 'branch'));
  const countryRaw = real(readField(flat, 'country'));

  const branch = await resolveBranch(branchRaw);

  return {
    // Keyed by the question as asked, for the agent to read.
    answers: labelledAnswers(answers),
    fullName: fullName || (isTest ? 'Test lead' : 'Unnamed lead'),
    // Arabic-Indic digits are rewritten here as well as in the model's setter:
    // the raw value is compared and logged before it ever reaches the setter.
    phone: toWesternDigits(phone),
    email: email || undefined,
    courseRaw: courseRaw || undefined,
    branchRaw: branchRaw || undefined,
    countryRaw: countryRaw || undefined,
    branch: branch?._id,
    isTest,
    flat,
  };
}
