import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import rateLimit from 'express-rate-limit';

import env from './config/env.js';
import logger from './utils/logger.js';
import { notFoundHandler, errorHandler } from './middleware/error.js';

import authRoutes from './modules/auth/auth.routes.js';
import userRoutes from './modules/users/users.routes.js';
import branchRoutes from './modules/branches/branches.routes.js';
import leadRoutes from './modules/leads/leads.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import deviceRoutes from './modules/devices/devices.routes.js';
import { pushStatus } from './services/push.service.js';
import dashboardRoutes from './modules/dashboard/dashboard.routes.js';
import metaRoutes from './modules/meta/meta.routes.js';
import { tiktokRouter, snapchatRouter } from './modules/platforms/index.js';
import customerRoutes from './modules/customers/customers.routes.js';

/** Paths whose raw request body must be kept for HMAC verification. */
const WEBHOOK_PATHS = ['/api/meta/webhook', '/api/tiktok/webhook', '/api/snapchat/webhook'];

export function createApp() {
  const app = express();

  // Behind nginx / a load balancer, so req.ip is the real client.
  app.set('trust proxy', 1);

  app.use(helmet());
  app.use(compression());
  app.use(
    cors({
      origin(origin, cb) {
        // Same-origin and server-to-server calls arrive without an Origin.
        if (!origin || env.corsOrigins.includes(origin)) return cb(null, true);

        // Refuse by withholding the CORS headers, never by throwing: an error
        // raised here reaches the error handler and turns a rejected preflight
        // into a 500, which reads like the server is broken rather than like a
        // misconfigured CORS_ORIGINS. The browser still blocks the request.
        logger.warn(`Blocked cross-origin request from ${origin} — add it to CORS_ORIGINS if this is expected`);
        return cb(null, false);
      },
      credentials: true,
    }),
  );

  app.use(
    express.json({
      limit: '1mb',
      verify(req, _res, buf) {
        // Every ad network signs the exact bytes it sent, so the raw body has
        // to survive JSON parsing for each webhook path.
        if (WEBHOOK_PATHS.some((p) => req.originalUrl.startsWith(p))) req.rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: true }));

  if (!env.isProd) app.use(morgan('dev'));

  app.use(
    '/api',
    rateLimit({
      windowMs: 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      // Meta delivers bursts; the HMAC signature is the real gate there.
      skip: (req) => req.path.startsWith('/meta/webhook'),
    }),
  );

  app.get('/api/health', (_req, res) => {
    res.json({
      success: true,
      data: {
        service: 'tamkeen-crm-api',
        status: 'ok',
        env: env.NODE_ENV,
        metaConfigured: env.metaConfigured,
        /**
         * How many Facebook pages are mapped to a branch, and how many have
         * their own token. Counts only — no id, no secret, nothing a caller
         * could use. They are here because the platforms screen shows nothing
         * at all when a page map is missing, and that silence reads exactly
         * like a server that was never redeployed. One unauthenticated number
         * tells the two apart.
         */
        /*
          Whether the feedback half is switched on, and which Graph version
          everything is spoken against. Both for the same reason as the counts
          below: a boolean and a version string give away nothing, and they
          are the only way to tell "the variables were added and the service
          restarted" from "the dashboard says they are there and the running
          process never saw them" — which look identical from the outside and
          are the two things that actually go wrong at deploy time.
        */
        metaFeedbackConfigured: env.metaCapiConfigured,
        graphVersion: env.META_GRAPH_VERSION,
        metaPagesMapped: Object.keys(env.metaPageBranches).length,
        metaPageTokens: Object.keys(env.metaPageTokens).length,

        /**
         * Whether push notifications are actually working, and which Firebase
         * project they go to.
         *
         * The credential is a long JSON blob pasted into a deployment
         * dashboard, and every way it can arrive wrong — truncated, double
         * quoted, the wrong file — produces the same silence: the API looks
         * healthy and simply never notifies anyone. The project id is the
         * public half of the credential and identifies nothing secret, so it
         * can be read from outside to tell "not configured" apart from
         * "configured and broken".
         */
        pushReady: pushStatus().ready,
        pushProject: pushStatus().projectId,

        time: new Date().toISOString(),
      },
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/branches', branchRoutes);
  app.use('/api/leads', leadRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/devices', deviceRoutes);
  app.use('/api/customers', customerRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/meta', metaRoutes);
  app.use('/api/tiktok', tiktokRouter);
  app.use('/api/snapchat', snapchatRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp;
