import mongoose from 'mongoose';
import {
  AD_PLATFORM_VALUES,
  LEAD_STATUS,
  LEAD_STATUS_VALUES,
  LEAD_SOURCE,
  LEAD_SOURCE_VALUES,
  LEAD_DATA_ISSUE_VALUES,
  TERMINAL_STATUSES,
  DEFAULT_CURRENCY,
} from '../config/constants.js';
import { normalizePhone } from '../utils/phone.js';

/**
 * A potential trainee. Created automatically from a Meta Lead Ads form, or by
 * hand for walk-ins and phone enquiries.
 *
 * Meta compliance note: this record exists solely to let Tamkeen answer the
 * enquiry the person themselves submitted. It is never exported to third
 * parties — see docs/META_COMPLIANCE.md.
 */
const leadSchema = new mongoose.Schema(
  {
    // --- Identity -----------------------------------------------------
    fullName: { type: String, required: true, trim: true },
    /**
     * Stored normalised (971501234567) so duplicates actually collide.
     *
     * Required only while the lead is not flagged with a data issue. A form
     * that reaches us without a usable number is a real person who filled in
     * a real ad, and refusing to store them lost them for good — the network
     * has already been told the delivery succeeded and never sends it again.
     * Better an incomplete record somebody can look at than none.
     */
    phone: {
      type: String,
      trim: true,
      set: normalizePhone,
      index: true,
      required: [
        function requiredUnlessFlagged() {
          return !this.dataIssue;
        },
        'A lead needs a phone number unless it is flagged with a data issue',
      ],
    },
    email: { type: String, trim: true, lowercase: true },

    /**
     * Why this lead arrived incomplete, if it did. Separate from `status`,
     * which tracks the sale: see LEAD_DATA_ISSUE for the reasoning.
     */
    dataIssue: { type: String, enum: LEAD_DATA_ISSUE_VALUES, index: true },

    /**
     * A delivery from a platform's lead-ads testing tool. Stored so the media
     * buyer can prove the integration works, excluded from distribution and
     * from the reports so it never reaches an agent or skews a number.
     */
    isTest: { type: Boolean, default: false, index: true },

    /** The country the person said they were in, when the form asked. */
    countryRaw: { type: String, trim: true },

    // --- Interest -----------------------------------------------------
    /**
     * The course as the ad asked for it, in the customer's own words.
     *
     * This is the only record of what the person wanted. There is no course
     * catalogue to point at: the centre's programmes change every term and the
     * name on the ad creative is the name that matters, so it is stored as
     * text and the dashboard groups by it.
     */
    courseRaw: { type: String, trim: true },
    /*
      The programme actually signed up for, which is often not the one the
      advert was about: someone answers a marketing advert, is talked through
      the options, and enrols on accounting. Kept apart from courseRaw so the
      media buyer's figures stay honest — the advert gets credit for the lead,
      not for a course it never mentioned — and so the registrar can see what
      the person is actually enrolled on.
    */
    enrolledCourse: { type: String, trim: true },
    /*
      Date of birth, carried on past-customer uploads. Stored, never required:
      an advert form does not ask for it and a lead without one is normal.
    */
    dateOfBirth: { type: Date },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },
    branchRaw: { type: String, trim: true },

    // --- Origin -------------------------------------------------------
    source: { type: String, enum: LEAD_SOURCE_VALUES, default: LEAD_SOURCE.MANUAL, index: true },

    /**
     * Ad attribution. Named `meta` from when Meta was the only integration; it
     * now carries TikTok and Snapchat too, distinguished by `network`. The name
     * stayed so existing records and the campaign reports keep working — read
     * it as "marketing metadata", not "Meta the company".
     */
    meta: {
      // Which ad network delivered this lead.
      network: { type: String, enum: AD_PLATFORM_VALUES, index: true },
      // The platform's own lead id — the strongest duplicate guard we have.
      // Unique across all networks, which is safe because each one issues ids
      // in its own namespace and we never mint these ourselves.
      leadgenId: { type: String, index: { unique: true, sparse: true } },
      formId: String,
      formName: String,
      pageId: String,
      pageName: String,
      adId: String,
      adName: String,
      campaignId: String,
      campaignName: String,
      adsetId: String,
      adsetName: String,
      // Sub-network inside the platform: 'fb' | 'ig' for Meta, unset elsewhere.
      platform: String,
      /**
       * Which rule decided this lead's branch.
       *
       * Written so a lead in the wrong branch can be traced instead of
       * argued about: "the form name matched" and "nothing matched, it fell
       * to the only active branch" look identical on the record otherwise.
       */
      branchVia: String,
      createdTime: Date,
      // Everything Meta sent, verbatim, for audit and for fields we do not
      // model yet. Never rendered to the browser unfiltered.
      rawFields: { type: Map, of: String },
    },

    // --- Ownership ----------------------------------------------------
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    assignedAt: { type: Date },
    // Kept so a reassignment leaves a visible trail on the record itself.
    previousAssignees: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

    // --- Pipeline -----------------------------------------------------
    status: { type: String, enum: LEAD_STATUS_VALUES, default: LEAD_STATUS.NEW, index: true },
    statusChangedAt: { type: Date, default: Date.now },
    lostReason: { type: String, trim: true },

    // --- Follow-up ----------------------------------------------------
    contactAttempts: { type: Number, default: 0, min: 0 },
    firstContactedAt: { type: Date },
    lastActivityAt: { type: Date, default: Date.now, index: true },
    nextFollowUpAt: { type: Date, index: true },

    // --- Outcome ------------------------------------------------------
    enrolledAt: { type: Date },
    dealValue: { type: Number, min: 0 },
    currency: { type: String, default: DEFAULT_CURRENCY },

    // --- Housekeeping -------------------------------------------------
    tags: [{ type: String, trim: true }],
    // Set when this record was recognised as a repeat of an earlier lead.
    duplicateOf: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
    /**
     * An old list, not someone who just raised their hand.
     *
     * A spreadsheet of five thousand former enquiries and a lead who filled
     * in a form two minutes ago were the same thing to this system. Each
     * import buried the day's real leads under rows that were months cold,
     * and the people who should have been called first were the hardest to
     * find — so the ads the centre is paying for right now were answered
     * slowest.
     *
     * Kept apart from `source` on purpose. Source says where a record came
     * from and is a fact that never changes; this says how it should be
     * worked, and it does change — the moment someone cold turns out to be
     * interested they belong with the live pipeline, and their source must
     * stay what it always was.
     */
    isCold: { type: Boolean, default: false, index: true },

    // When a cold record became a live one, so the question "is working the
    // old lists worth it" has an answer rather than an opinion.
    promotedFromColdAt: { type: Date },

    isDuplicate: { type: Boolean, default: false, index: true },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { virtuals: true } },
);

// The three queries the app actually runs: an agent's own list, a leader's
// branch list, and the follow-up reminder sweep.
leadSchema.index({ assignedTo: 1, status: 1, lastActivityAt: -1 });
leadSchema.index({ branch: 1, status: 1, createdAt: -1 });
// The two lists are now separate queries, and each wants its own index.
leadSchema.index({ isCold: 1, branch: 1, createdAt: -1 });
leadSchema.index({ nextFollowUpAt: 1, status: 1 });
leadSchema.index({ fullName: 'text', email: 'text', courseRaw: 'text' });

/**
 * Minutes between the lead arriving and the first contact attempt.
 *
 * Null when the contact came before the record did. That is not a fast
 * response, it is a past customer whose file carries the day the centre
 * actually rang them — months before anybody typed the row in. Subtracting
 * the two gave a large negative number, which the profile rendered as
 * "-80,809 min" and every average quietly absorbed.
 */
leadSchema.virtual('responseMinutes').get(function () {
  if (!this.firstContactedAt) return null;
  const minutes = Math.round((this.firstContactedAt - this.createdAt) / 60000);
  return minutes < 0 ? null : minutes;
});

leadSchema.virtual('isOpen').get(function () {
  return !TERMINAL_STATUSES.includes(this.status);
});

leadSchema.virtual('activities', {
  ref: 'Activity',
  localField: '_id',
  foreignField: 'lead',
});

export default mongoose.model('Lead', leadSchema);
