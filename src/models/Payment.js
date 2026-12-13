import mongoose from 'mongoose';
import { DEFAULT_CURRENCY } from '../config/constants.js';
import { normalizePhone } from '../utils/phone.js';

/**
 * Money actually received against one registration.
 *
 * A lead already carried `dealValue`: what the course costs. That is a price,
 * not a payment, and the two were the same number — so a trainee who had paid
 * a deposit and a trainee who had paid in full were indistinguishable, and
 * "revenue" meant "the total of everything anyone agreed to".
 *
 * Each row is one receipt. Instalments are rows, refunds are negative rows,
 * and what is outstanding is the price minus their sum.
 */
export const PAYMENT_METHOD = Object.freeze({
  CASH: 'cash',
  CARD: 'card',
  BANK_TRANSFER: 'bank_transfer',
  CHEQUE: 'cheque',
  ONLINE: 'online',
  OTHER: 'other',
});

export const PAYMENT_METHOD_VALUES = Object.values(PAYMENT_METHOD);

const paymentSchema = new mongoose.Schema(
  {
    // The registration this money is against. A trainee enrolled on two
    // diplomas has two leads, and a payment belongs to exactly one of them.
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },

    /**
     * The payer's number, copied from the lead at the time of writing.
     *
     * Denormalised on purpose. The customer profile groups registrations by
     * number, and totalling someone's payments across branches otherwise
     * means loading every lead first. Normalised through the same function as
     * the lead's own, so the two always agree.
     */
    phone: { type: String, required: true, trim: true, set: normalizePhone, index: true },

    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },

    /**
     * Negative is allowed, and means a refund.
     *
     * Kept as one signed column rather than a type flag, so a total is a sum
     * and cannot be got wrong by forgetting to subtract.
     */
    amount: { type: Number, required: true },
    currency: { type: String, default: DEFAULT_CURRENCY },
    method: { type: String, enum: PAYMENT_METHOD_VALUES, default: PAYMENT_METHOD.CASH },

    // When the money arrived, which is not when somebody got round to typing
    // it in. Reports are built on this, never on createdAt.
    paidAt: { type: Date, default: Date.now, index: true },

    reference: { type: String, trim: true, maxlength: 120 },
    note: { type: String, trim: true, maxlength: 2000 },

    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

// The two queries this table exists for: one customer's history, and a
// branch's takings over a period.
paymentSchema.index({ phone: 1, paidAt: -1 });
paymentSchema.index({ branch: 1, paidAt: -1 });

export default mongoose.model('Payment', paymentSchema);
