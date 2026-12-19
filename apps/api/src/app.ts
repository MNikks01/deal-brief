import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { SecretBox } from "./lib/secrets.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { ConnectionRepository } from "./modules/connections/repository.js";
import { connectionRoutes } from "./modules/connections/routes.js";
import { DealRepository } from "./modules/deals/repository.js";
import { dealRoutes } from "./modules/deals/routes.js";
import { healthRoutes } from "./modules/health/routes.js";
import { sources } from "./modules/sync/sources.js";

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in the domain files, SQL in repositories. */
export function buildApp({ config, pool, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const perKey = (limit: number) => perMinute(limit, (_req, res) => `key:${res.locals.apiKeyId}`);
  const { openGmail, openHubSpot } = sources(config);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  // Room for a 100,000-character transcript in a script that takes 3 bytes a character.
  app.use(express.json({ limit: "400kb" }));
  app.use(
    connectionRoutes({
      repo: new ConnectionRepository(pool, new SecretBox(config.SECRET_KEY)),
      checkGmail:
        openGmail && ((token) => metrics.track("gmail", async () => (await (await openGmail(token)).profile()).emailAddress.toLowerCase())),
      checkHubSpot: (token) => metrics.track("hubspot", () => openHubSpot(token).account()),
      authenticate,
      limit: perKey(config.CONNECT_RATE_LIMIT_PER_MINUTE),
    }),
  );
  app.use(
    dealRoutes({
      repo: new DealRepository(pool),
      authenticate,
      idempotency: idempotency(pool),
      briefLimit: perKey(config.BRIEF_RATE_LIMIT_PER_MINUTE),
    }),
  );
  return finish(app);
}
