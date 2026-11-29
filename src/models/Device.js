import mongoose from 'mongoose';

/**
 * One browser or installed app that a person has allowed to notify them.
 *
 * A person is not a device. The same agent signs in on their phone and on the
 * office desktop, and a lead should buzz both — so this is a collection
 * rather than a field on User.
 *
 * Tokens are issued by Firebase and are not secret in the way a password is:
 * holding one lets you be notified, not read anything. They are still scoped
 * to a user and never returned to the browser.
 */
const deviceSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    /**
     * The FCM registration token.
     *
     * Unique across users on purpose. Firebase reissues the same token to
     * whoever installs on that browser profile, so when a phone changes hands
     * — or two people share the office machine — the token must move to the
     * new owner rather than notify the old one about leads they no longer
     * have.
     */
    token: { type: String, required: true, unique: true, index: true },

    /** 'web' today; 'android' / 'ios' when a native app registers too. */
    platform: { type: String, enum: ['web', 'android', 'ios'], default: 'web' },

    /** For the admin screen: "Chrome on Android", "Safari on iPhone". */
    userAgent: { type: String, trim: true },

    /**
     * Refreshed on every sign-in. A token nobody has used for months belongs
     * to a phone that was replaced, and sending to it wastes a call and
     * eventually trips Firebase's unregistered-token errors.
     */
    lastSeenAt: { type: Date, default: Date.now, index: true },

    /**
     * Set when Firebase tells us the token is dead. Kept rather than deleted
     * so the platforms screen can still say "this person had a device and it
     * stopped working", which is the difference between a phone that was
     * replaced and someone who never enabled notifications at all.
     */
    failedAt: { type: Date },
    failureReason: { type: String, trim: true },
  },
  { timestamps: true },
);

/** The send path: every live device for a set of users. */
deviceSchema.index({ user: 1, failedAt: 1 });

export default mongoose.model('Device', deviceSchema);
