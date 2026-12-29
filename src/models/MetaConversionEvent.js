import mongoose from 'mongoose';

export const CAPI_STATUS = Object.freeze({
  PENDING: 'pending',
  SENT: 'sent',
  FAILED: 'failed',
  /** Deliberately not sent: too old to count, or the lead is not a Meta one. */
  SKIPPED: 'skipped',
});

export const CAPI_STATUS_VALUES = Object.values(CAPI_STATUS);

/**
 * One lead-stage event owed to Meta, written the moment the stage changes and
 * posted to the Conversions API afterwards.
 *
 * Meta's lead ads can only be judged — and only learn — if the centre tells it
 * what happened to each lead after the form was submitted. Without that, every
 * lead looks identical from Ads Manager: a campaign producing nothing but wrong
 * numbers and a campaign filling the classroom report the same cost per lead,
 * and the media buyer has no way to tell them apart or to let Meta optimise
 * towards the people who actually enrol.
 *
 * A queue rather than a direct call, for three reasons Meta's own guide forces:
 *
 *   - Every stage must be reported, including the raw lead, and the history
 *     rather than a snapshot. A lead that moved three times owes three events,
 *     so the events are rows, not a field on the lead.
 *   - A batch is rejected whole. One malformed row must not take the others
 *     with it, so rows are sent in small batches and each carries its own
 *     outcome.
 *   - The post can fail for reasons that have nothing to do with us — an
 *     expired token, a Graph outage. The stage change has already happened and
 *     must not be lost because the network was down for a minute.
 *
 * Nothing here is customer data beyond what Meta already holds: the lead id is
 * Meta's own, and the contact details are hashed before they are sent and are
 * never stored on this row.
 */
const metaConversionEventSchema = new mongoose.Schema(
  {
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },

    /**
     * Meta's own lead id, unhashed. The whole integration hinges on it: an
     * event carrying anything else is rejected outright, and one carrying
     * nothing is accepted but never attached to the campaign it came from.
     */
    leadgenId: { type: String, required: true, index: true },

    /**
     * The Facebook page the lead came from, which decides where the event
     * goes: the branches advertise from separate business accounts, and a
     * dataset belongs to one account.
     *
     * Stored rather than resolved once, because it is a fact about the lead.
     * Which dataset that page maps to is configuration, and stays in the
     * configuration — so correcting a wrong mapping fixes the events still
     * waiting, instead of leaving them addressed to the wrong account.
     */
    pageId: { type: String, index: true },

    /** The funnel stage, in the centre's own words. Free text, per Meta. */
    eventName: { type: String, required: true, trim: true },

    /** When the stage was reached. Not when we got round to sending it. */
    eventTime: { type: Date, required: true, index: true },

    status: {
      type: String,
      enum: CAPI_STATUS_VALUES,
      default: CAPI_STATUS.PENDING,
      index: true,
    },

    attempts: { type: Number, default: 0, min: 0 },
    lastAttemptAt: { type: Date },
    sentAt: { type: Date },

    lastError: { type: String, trim: true },
    /** Graph's own code, so an expired token (190) is one query away. */
    lastErrorCode: { type: Number },

    /** Why a row was skipped, when it was. */
    skippedReason: { type: String, trim: true },
  },
  { timestamps: true },
);

/*
  One row per lead per stage.

  A status set back and forth between the same two values would otherwise owe
  Meta the same event twice, and a retry that half-succeeded would duplicate
  whatever it had already sent. Meta de-duplicates on its side too, but only
  for a window, and double-counting a stage teaches the model the wrong shape
  of funnel.
*/
metaConversionEventSchema.index({ leadgenId: 1, eventName: 1 }, { unique: true });

/** The queue, oldest first: the order the stages actually happened in. */
metaConversionEventSchema.index({ status: 1, eventTime: 1 });

export default mongoose.model('MetaConversionEvent', metaConversionEventSchema);
