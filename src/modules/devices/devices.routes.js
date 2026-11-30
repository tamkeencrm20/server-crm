import { Router } from 'express';
import { z } from 'zod';

import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/errors.js';
import Device from '../../models/Device.js';
import { DEFAULT_TIMEZONE } from '../../config/constants.js';
import {
  pushConfigured,
  pushToUsers,
  registerDevice,
  unregisterDevice,
} from '../../services/push.service.js';

const router = Router();

router.use(authenticate);

const registerSchema = z.object({
  // Firebase tokens run to about 160 characters today and have grown before,
  // so the ceiling is generous rather than exact.
  token: z.string().trim().min(20).max(4096),
  platform: z.enum(['web', 'android', 'ios']).default('web'),
});

/**
 * Register this browser or app for notifications.
 *
 * Called after the person grants permission, and again on every sign-in:
 * Firebase rotates tokens on its own schedule, and a stale one simply stops
 * being delivered to with no error anyone would notice.
 */
router.post(
  '/',
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const device = await registerDevice(req.user._id, {
      token: req.body.token,
      platform: req.body.platform,
      userAgent: req.get('user-agent'),
    });

    res.status(201).json({
      success: true,
      data: { id: device._id, platform: device.platform, registeredAt: device.createdAt },
    });
  }),
);

/** Stop notifying this device — sign-out, or the person turning them off. */
router.delete(
  '/:token',
  asyncHandler(async (req, res) => {
    await unregisterDevice(req.params.token);
    res.json({ success: true, data: { removed: true } });
  }),
);

/**
 * Whether this person will actually be reached.
 *
 * The screen uses it to decide between "notifications are on" and the
 * install instructions. It reports the server's side only: whether a device
 * is registered. The browser checks its own permission, because the two can
 * disagree — a person can revoke permission in settings without the server
 * ever hearing about it.
 */
router.get(
  '/me',
  asyncHandler(async (req, res) => {
    const devices = await Device.find({ user: req.user._id })
      .select('platform userAgent lastSeenAt failedAt failureReason createdAt')
      .sort({ lastSeenAt: -1 })
      .lean();

    res.json({
      success: true,
      data: {
        pushConfigured: pushConfigured(),
        devices,
        activeCount: devices.filter((d) => !d.failedAt).length,
      },
    });
  }),
);

/**
 * Send a test notification to the caller's own devices.
 *
 * The only honest way to answer "will this actually reach my phone". Nothing
 * else proves the whole chain — permission, token, Firebase credentials,
 * service worker — is intact, and finding out from a real lead is finding
 * out too late.
 */
router.post(
  '/test',
  asyncHandler(async (req, res) => {
    // The time is in the body on purpose. Two identical notifications in a
    // row are hard to tell apart — the second one looks like the first one
    // still sitting there — and a person testing twice has no way to know
    // whether the new one arrived. It also gives every test its own tag, so
    // nothing can collapse them into one.
    const at = new Date().toLocaleTimeString('ar-AE', {
      timeZone: DEFAULT_TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const result = await pushToUsers([req.user._id], {
      title: 'تمكين CRM',
      body: `الإشعارات تعمل. رسالة تجريبية — ${at}`,
      link: '/',
      data: { type: 'test', sentAt: String(Date.now()) },
    });

    res.json({ success: true, data: result });
  }),
);

export default router;
