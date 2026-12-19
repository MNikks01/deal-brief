import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { IdParams, PageQuery } from "../../lib/params.js";
import { sameItem } from "../briefs/brief.js";
import type { DealRepository, DealRow } from "./repository.js";
import { viewDeal } from "./view.js";

const NoteIn = z.object({
  title: z.string().trim().min(1).max(200),
  // About two hours of talk.
  body: z.string().trim().min(1).max(100_000),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
});
const DecisionIn = z.object({
  item: z.enum(["step", "risk"]),
  source: z.string().max(40),
  quote: z.string().min(1).max(400),
  /** false takes the mark off again. */
  done: z.boolean(),
});
const NoteParams = IdParams.extend({ noteId: IdParams.shape.id });
const TIMELINE = 50;

export interface DealRouteDeps {
  repo: DealRepository;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  /** Each of these can cost a model call. */
  briefLimit: RequestHandler;
}

export function dealRoutes({ repo, authenticate, idempotency, briefLimit }: DealRouteDeps): Router {
  const router = Router();
  /** The caller's deal, or a 404 that does not say whether it exists. */
  const find = async (params: unknown, res: Response): Promise<DealRow | undefined> => {
    const deal = await repo.find(res.locals.apiKeyId!, IdParams.parse(params).id);
    if (!deal) res.status(404).json({ error: "Not found" });
    return deal;
  };

  router.get("/v1/deals", authenticate, async (req, res) => {
    const { deals, total } = await repo.list(res.locals.apiKeyId!, PageQuery.parse(req.query));
    const now = new Date();
    res.json({ deals: deals.map((d) => viewDeal(d, now)), total });
  });

  router.get("/v1/deals/:id", authenticate, async (req, res) => {
    const deal = await find(req.params, res);
    if (!deal) return;
    const [contacts, timeline] = await Promise.all([repo.contacts(deal.id), repo.timeline(deal.id, TIMELINE)]);
    res.json({ ...viewDeal(deal, new Date()), contacts, timeline });
  });

  router.post("/v1/deals/:id/brief", authenticate, briefLimit, async (req, res) => {
    if (!(await repo.rebrief(res.locals.apiKeyId!, IdParams.parse(req.params).id)))
      return void res.status(404).json({ error: "Not found, or the deal is closed" });
    res.status(202).json({ status: "queued" });
  });

  router.post("/v1/deals/:id/notes", authenticate, briefLimit, idempotency, async (req, res) => {
    const { title, body, occurredAt } = NoteIn.parse(req.body);
    const deal = await find(req.params, res);
    if (!deal) return;
    const at = occurredAt ? new Date(occurredAt) : new Date();
    const id = await repo.addNote(deal.id, { title: title.replaceAll("\0", ""), body: body.replaceAll("\0", ""), occurredAt: at });
    res.status(201).json({ id });
  });

  router.delete("/v1/deals/:id/notes/:noteId", authenticate, async (req, res) => {
    const { noteId } = NoteParams.parse(req.params);
    const deal = await find(req.params, res);
    if (!deal) return;
    if (!(await repo.removeNote(deal.id, noteId))) return void res.status(404).json({ error: "Not found" });
    res.status(204).end();
  });

  router.put("/v1/deals/:id/decisions", authenticate, async (req, res) => {
    const { done, ...item } = DecisionIn.parse(req.body);
    const deal = await find(req.params, res);
    if (!deal) return;
    const items = (item.item === "step" ? deal.brief?.body.steps : deal.brief?.body.risks) ?? [];
    if (!items.some((x) => sameItem(x, item)))
      return void res.status(409).json({ error: "The brief has changed; that item is no longer in it" });
    if (done) await repo.decide(deal.id, item);
    else
      await repo.undecide(
        deal.id,
        deal.decisions.filter((c) => c.item === item.item && sameItem(c, item)),
      );
    res.status(204).end();
  });
  return router;
}
