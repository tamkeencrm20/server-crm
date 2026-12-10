/**
 * One router shape, three ad networks.
 *
 * Meta, TikTok and Snapchat differ in how they sign a webhook, how they answer
 * the subscription handshake, and whether the delivery carries the answers or
 * only a lead id. Everything after that — dedupe, branch fallback, round-robin
 * distribution, the audit row, the agent's notification — is identical, and
 * lives in intakeLead. This factory holds the identical part so a fourth
 * network is a service file plus three lines of wiring.
 */
import { Router } from 'express';
import { z } from 'zod';
import env from '../../config/env.js';
import logger from '../../utils/logger.js';
import Lead from '../../models/Lead.js';
import Branch from '../../models/Branch.js';
import { authenticate, requireMediaBuyer } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, badRequest } from '../../utils/errors.js';
import { intakeLead } from '../../services/lead.service.js';
import { leadScopeFilter } from '../../middleware/scope.js';
import { resolveBranch } from '../../services/leadFields.js';
import { PLATFORM_SOURCE } from '../../config/constants.js';

/**
 * @param {object}   config
 * @param {string}   config.platform        one of AD_PLATFORM
 * @param {string}   config.signatureHeader header carrying the HMAC digest
 * @param {object}   config.service         the platform service module
 * @param {Function} config.extractDeliveries  (body) => [{ leadId, inlineLead, envelope }]
 */
export function createPlatformRouter({ platform, signatureHeader, service, extractDeliveries }) {
  const router = Router();
  const label = platform[0].toUpperCase() + platform.slice(1);

  // -------------------------------------------------------------------------
  // Webhook — called by the network, never by the browser. No session auth;
  // the caller proves itself with the app-secret HMAC instead.
  // -------------------------------------------------------------------------

  router.get('/webhook', (req, res) => {
    const challenge = service.verifySubscription({
      token: req.query['hub.verify_token'] ?? req.query.verify_token ?? req.query.token,
      challenge: req.query['hub.challenge'] ?? req.query.challenge ?? 'ok',
    });

    if (challenge === null) {
      logger.warn(`Rejected ${label} webhook verification: token mismatch`);
      return res.sendStatus(403);
    }

    logger.info(`${label} webhook verified`);
    return res.status(200).send(challenge);
  });

  /**
   * Lead delivery. The network expects a fast 200 and retries anything else,
   * so the response goes out before any work starts. The unique lead-id index
   * is what makes those retries harmless.
   */
  router.post(
    '/webhook',
    asyncHandler(async (req, res) => {
      if (!service.verifySignature(req.rawBody ?? Buffer.from(''), req.get(signatureHeader))) {
        logger.warn(`Rejected ${label} webhook delivery: bad signature`);
        return res.sendStatus(401);
      }

      res.sendStatus(200);

      let deliveries = [];
      try {
        // A network may need the raw text rather than what express.json made
        // of it — TikTok does, because its ids are too long to survive being
        // held as doubles.
        const body = service.parseBody
          ? service.parseBody(req.rawBody ?? '', req.body ?? {})
          : req.body ?? {};
        deliveries = extractDeliveries(body) ?? [];
      } catch (err) {
        logger.error(`Could not read the ${label} webhook payload`, err);
        return;
      }

      for (const delivery of deliveries) {
        // Deliberately not awaited: the response is already out.
        processDelivery(delivery).catch((err) =>
          logger.error(`Failed to process ${label} lead event`, err),
        );
      }
    }),
  );

  /** Map one delivery and push it through the shared intake pipeline. */
  async function processDelivery({ leadId, inlineLead, envelope = {} }) {
    // Some networks put the answers straight in the webhook; others send only
    // a reference and expect a pull. Prefer what we already have.
    let raw = inlineLead;
    if (!raw || !hasAnswers(raw)) {
      if (!leadId) return;
      // The envelope goes with it: TikTok's pull is scoped to an advertiser and
      // a form, not to a lead id, so without it there is nothing to ask for.
      raw = await service.fetchLead(leadId, envelope);
    }

    if (!raw) {
      logger.error(`Could not obtain ${label} lead ${leadId}, dropping the event`);
      return;
    }

    const draft = await service.mapLeadToDraft(raw, { ...envelope, leadId });
    await finishIntake(draft, `${label} lead ${leadId}`);
  }

  // -------------------------------------------------------------------------
  // Operator-facing: the media buyer's own domain, plus admins.
  // -------------------------------------------------------------------------

  router.use(authenticate);

  router.get(
    '/status',
    requireMediaBuyer,
    asyncHandler(async (req, res) => {
      // Scoped like every other list: a branch's media buyer counts that
      // branch's traffic, not the whole company's.
      const filter = { 'meta.network': platform, ...leadScopeFilter(req.user) };
      const [total, last] = await Promise.all([
        Lead.countDocuments(filter),
        Lead.findOne(filter).sort({ createdAt: -1 }).select('createdAt meta.formName meta.campaignName'),
      ]);

      res.json({
        success: true,
        data: {
          ...(await service.integrationStatus()),
          totalLeads: total,
          lastLeadAt: last?.createdAt ?? null,
          lastCampaign: last?.meta?.campaignName ?? null,
        },
      });
    }),
  );

  /**
   * Register this server's webhook with the network, and read back what the
   * network thinks it is sending us.
   *
   * Only mounted for a network whose registration is an API call rather than a
   * page in its own dashboard — TikTok today. The alternative is an operator
   * copying four secrets into a terminal, which is how they end up pasted into
   * chats and screenshots.
   *
   * The callback URL is derived from the request rather than configured, so it
   * cannot drift away from where this server is actually reachable.
   */
  if (service.subscribe) {
    const callbackUrl = (req) =>
      `${env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`}/api/${platform}/webhook`;

    /**
     * Trade the authorization redirect's `auth_code` for a stored token.
     *
     * The code is all the operator carries, and it is nearly harmless: single
     * use, and dead within the hour. The app secret stays here, and the token
     * it buys is never returned — only the ad accounts it reaches, so the page
     * can confirm the right account was authorized.
     */
    if (service.authorize) {
      router.post(
        '/authorize',
        requireMediaBuyer,
        validate(z.object({ authCode: z.string().trim().min(1) })),
        asyncHandler(async (req, res) => {
          const result = await service.authorize(req.body.authCode);
          if (!result.ok) throw badRequest(result.message ?? `${label} refused the authorization`);
          res.json({
            success: true,
            data: {
              advertiserIds: result.advertiserIds ?? [],
              // Reported so the page can warn immediately rather than let the
              // operator discover it from a bare "No permission" two steps on.
              canReadLeads: result.canReadLeads,
            },
          });
        }),
      );
    }

    router.post(
      '/subscribe',
      requireMediaBuyer,
      asyncHandler(async (req, res) => {
        const url = callbackUrl(req);
        const result = await service.subscribe(url);
        if (!result.ok) throw badRequest(result.message ?? `${label} refused the subscription`);
        res.json({ success: true, data: { ...result, callbackUrl: url } });
      }),
    );

    router.get(
      '/subscription',
      requireMediaBuyer,
      asyncHandler(async (req, res) => {
        const result = await service.getSubscriptions();
        const expected = callbackUrl(req);
        res.json({
          success: true,
          data: {
            ...result,
            expectedCallbackUrl: expected,
            // The one thing worth knowing: is a subscription pointed at *this*
            // deployment? A live subscription aimed at a dead URL looks healthy
            // in TikTok's dashboard and delivers nothing.
            pointingHere: Boolean(
              result.subscriptions?.some((s) => s.callback_url === expected),
            ),
          },
        });
      }),
    );
  }

  // TikTok's own end-to-end test. Worth exposing because the obvious way to
  // test a form — previewing it in Ads Manager — generates no lead and fires
  // no webhook, so it proves nothing and looks like a failure when it is not.
  if (service.createTestLead) {
    router.get(
      '/forms',
      requireMediaBuyer,
      asyncHandler(async (req, res) => {
        const result = await service.leadForms();
        if (!result.ok) throw badRequest(result.message ?? `${label} would not list the forms`);
        res.json({ success: true, data: result });
      }),
    );

    router.post(
      '/test-lead',
      requireMediaBuyer,
      validate(z.object({ pageId: z.string().trim().min(1) })),
      asyncHandler(async (req, res) => {
        const result = await service.createTestLead(req.body.pageId);
        if (!result.ok) throw badRequest(result.message ?? `${label} would not create a test lead`);
        res.json({ success: true, data: result });
      }),
    );
  }

  /** Replay one lead by id — the recovery path when a delivery was missed. */
  router.post(
    '/leads/:leadId/sync',
    requireMediaBuyer,
    asyncHandler(async (req, res) => {
      // Scope comes off the query string because TikTok's pull needs it: a
      // lead id alone identifies nothing it will answer. Meta and Snapchat
      // ignore the second argument.
      const scope = {
        pageId: req.query.page_id,
        advertiserId: req.query.advertiser_id,
        libraryId: req.query.library_id,
        leadSource: req.query.lead_source,
      };

      const raw = await service.fetchLead(req.params.leadId, scope);
      if (!raw) throw badRequest(`Could not fetch that lead from ${label}, check the access token`);

      const draft = await service.mapLeadToDraft(raw, { ...scope, leadId: req.params.leadId });
      const result = await finishIntake(draft, `${label} replay ${req.params.leadId}`);

      res.json({ success: true, data: { leadId: result.lead._id, duplicate: result.duplicate } });
    }),
  );

  return router;
}

/** Did this payload actually carry the form answers, or only a reference? */
function hasAnswers(raw) {
  // `changes` is TikTok's, `lead_data` its Business API's; the rest are Meta's
  // and Snapchat's. Missing one here is not a dropped lead but a pointless
  // round trip to the network for answers already in hand.
  const answers =
    raw.changes ??
    raw.lead_data ??
    raw.field_data ??
    raw.form_data ??
    raw.answers ??
    raw.fields ??
    raw.form_response ??
    raw.user_data;
  if (!answers) return false;
  return Array.isArray(answers) ? answers.length > 0 : Object.keys(answers).length > 0;
}

/**
 * The last two steps every network shares: fall back to the only branch when
 * the form did not ask, then run the shared intake.
 */
async function finishIntake(draft, label) {
  if (!draft.branch) {
    const active = await Branch.find({ isActive: true }).select('_id').limit(2).lean();
    if (active.length === 1) draft.branch = active[0]._id;
  }

  const result = await intakeLead(draft, { autoAssign: true });
  logger.info(
    `${label} -> ${result.duplicate ? 'duplicate of' : 'created as'} ${result.lead._id}` +
      (result.assignment?.assigned ? `, assigned to ${result.assignment.agent.name}` : ', unassigned'),
  );
  return result;
}
