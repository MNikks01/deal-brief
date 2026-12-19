import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { IdParams } from "../../lib/params.js";
import { SourceError } from "../sync/fetch.js";
import type { ConnectionRepository, Kind } from "./repository.js";

const GmailIn = z.object({ refreshToken: z.string().min(10).max(2000) });
const HubSpotIn = z.object({ token: z.string().min(10).max(500) });
/** Tries a credential against the service and returns the account it belongs to. */
type Check = (secret: string) => Promise<string>;

export interface ConnectionRouteDeps {
  repo: ConnectionRepository;
  /** Unset when the server has no Google client. */
  checkGmail?: Check | undefined;
  checkHubSpot: Check;
  authenticate: RequestHandler;
  /** Adding a connection calls an outside service, so it has its own per-key limit. */
  limit: RequestHandler;
}

export function connectionRoutes({ repo, checkGmail, checkHubSpot, authenticate, limit }: ConnectionRouteDeps): Router {
  const router = Router();
  const owner = (res: { locals: { apiKeyId?: number } }) => res.locals.apiKeyId!;

  router.get("/v1/connections", authenticate, async (_req, res) => {
    res.json({ connections: await repo.list(owner(res)) });
  });

  const add =
    (kind: Kind, name: string, secretOf: (body: unknown) => string, check: Check | undefined): RequestHandler =>
    async (req, res) => {
      const secret = secretOf(req.body);
      if (!check) return void res.status(503).json({ error: `${name} is not configured on this server` });
      let account: string;
      try {
        account = await check(secret);
      } catch (err) {
        if (!(err instanceof SourceError)) throw err;
        if (err.kind === "retry") return void res.status(502).json({ error: `${name} did not answer, try again` });
        return void res.status(400).json({ error: `${name} refused this credential` });
      }
      res.json({ id: await repo.save(owner(res), kind, account, secret), account });
    };
  router.put(
    "/v1/connections/gmail",
    authenticate,
    limit,
    add("gmail", "Gmail", (b) => GmailIn.parse(b).refreshToken, checkGmail),
  );
  router.put(
    "/v1/connections/hubspot",
    authenticate,
    limit,
    add("hubspot", "HubSpot", (b) => HubSpotIn.parse(b).token, checkHubSpot),
  );

  router.post("/v1/connections/:id/sync", authenticate, limit, async (req, res) => {
    const ok = await repo.syncNow(owner(res), IdParams.parse(req.params).id);
    if (!ok) return void res.status(404).json({ error: "Not found, or it needs a new credential" });
    res.status(202).json({ status: "queued" });
  });
  router.delete("/v1/connections/:id", authenticate, async (req, res) => {
    if (!(await repo.remove(owner(res), IdParams.parse(req.params).id))) return void res.status(404).json({ error: "Not found" });
    res.status(204).end();
  });
  return router;
}
