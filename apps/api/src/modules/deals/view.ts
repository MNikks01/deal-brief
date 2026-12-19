import { sameItem } from "../briefs/brief.js";
import { factRisks, WORD_SEVERITY } from "../briefs/facts.js";
import type { DealRow, Decision } from "./repository.js";

const marked = (d: DealRow, item: Decision["item"], x: { source: string; quote: string }) =>
  d.decisions.some((c) => c.item === item && sameItem(c, x));
const SEVERITY = { high: 0, medium: 1 };

/** A deal as the API returns it: the stored brief, what people have marked done, and flags worked out as of now. */
export function viewDeal(d: DealRow, now: Date) {
  const today = now.toISOString().slice(0, 10);
  const steps = (d.brief?.body.steps ?? [])
    .map((s) => ({ ...s, done: marked(d, "step", s), overdue: s.due !== null && s.due < today }))
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.due ?? "9999").localeCompare(b.due ?? "9999"));
  const promise = steps.find((s) => s.owner === "us" && !s.done && s.due);
  const facts = factRisks({ ...d, oldestPromise: promise?.due ?? null }, now);
  const words = (d.brief?.body.risks ?? []).map((r) => ({ ...r, severity: WORD_SEVERITY[r.kind], dismissed: marked(d, "risk", r) }));
  return {
    id: d.id,
    name: d.name,
    amount: d.amount,
    currency: d.currency,
    stage: d.stage,
    rep: d.rep,
    closeDate: d.closeDate,
    lastInAt: d.lastInAt?.toISOString() ?? null,
    lastOutAt: d.lastOutAt?.toISOString() ?? null,
    /** A newer brief is due or being written. */
    updating: d.writing,
    brief: d.brief && {
      by: d.brief.by,
      at: d.brief.at.toISOString(),
      dropped: d.brief.dropped,
      read: d.brief.body.read,
      total: d.brief.body.total,
    },
    summary: d.brief?.body.summary ?? [],
    steps,
    risks: [...facts.map((f) => ({ ...f, source: null, quote: null, dismissed: false })), ...words].sort(
      (a, b) => Number(a.dismissed) - Number(b.dismissed) || SEVERITY[a.severity] - SEVERITY[b.severity],
    ),
  };
}
