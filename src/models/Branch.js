import mongoose from 'mongoose';
import { DISTRIBUTION_STRATEGY, DISTRIBUTION_STRATEGY_VALUES, DEFAULT_TIMEZONE } from '../config/constants.js';

/**
 * A physical training branch (Ajman, Dubai, ...). New branches can be added at
 * any time — nothing in the system hardcodes a branch list.
 */
const branchSchema = new mongoose.Schema(
  {
    // Short stable key used in URLs and Meta form mapping, e.g. "ajman".
    code: { type: String, required: true, unique: true, lowercase: true, trim: true, match: /^[a-z0-9_-]+$/ },
    name: {
      ar: { type: String, required: true, trim: true },
      en: { type: String, required: true, trim: true },
    },
    city: {
      ar: { type: String, trim: true },
      en: { type: String, trim: true },
    },
    address: { type: String, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    timezone: { type: String, default: DEFAULT_TIMEZONE },

    // How incoming leads for this branch are spread over its agents.
    distributionStrategy: {
      type: String,
      enum: DISTRIBUTION_STRATEGY_VALUES,
      default: DISTRIBUTION_STRATEGY.ROUND_ROBIN,
    },

    /**
     * Distribution switched off by hand, for now.
     *
     * Deliberately separate from `distributionStrategy: 'manual'`, which says
     * how this branch distributes when it does. Folding the two together
     * would mean pausing overwrites the strategy and resuming has to guess
     * what it used to be — and the guess is wrong for any branch that was
     * deliberately set to least-loaded.
     *
     * The case this exists for: a few thousand numbers go in from a
     * spreadsheet, or an ad is switched on and the volume is more than the
     * team can answer. The leader stops the tap, works through the backlog,
     * and turns it back on. Leads keep arriving and wait in the unassigned
     * queue; nothing is lost, it simply is not handed out.
     */
    distributionPaused: { type: Boolean, default: false },
    distributionPausedAt: { type: Date },
    distributionPausedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);

branchSchema.index({ isActive: 1 });

export default mongoose.model('Branch', branchSchema);
