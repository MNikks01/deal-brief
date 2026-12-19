import { z } from "zod";

/** Something a brief can quote: an email (m12) or a call note (n3). */
export interface Source {
  ref: string;
  side: "us" | "buyer" | "call";
  who: string;
  at: Date;
  title: string;
  text: string;
}

export const WORD_RISKS = ["champion_left", "budget", "competitor", "approval", "timing", "doubt"] as const;

const Statement = z.object({ text: z.string().max(400), source: z.string().max(40), quote: z.string().max(400) });
/** What the model returns. Nothing in it is shown until `verify` has found its quote in the source it names. */
export const Draft = z.object({
  summary: z.array(Statement).max(6),
  steps: z.array(Statement.extend({ owner: z.enum(["us", "buyer"]), due: z.string().max(40).nullable() })).max(12),
  risks: z.array(Statement.extend({ kind: z.enum(WORD_RISKS) })).max(8),
});
export type Draft = z.infer<typeof Draft>;
export type Statement = z.infer<typeof Statement>;
export type Step = Draft["steps"][number];
export type WordRisk = Draft["risks"][number];

/** What is stored: a verified draft, and how many of the deal's messages and notes it was written from. */
export const Brief = Draft.extend({ read: z.number().int(), total: z.number().int() });
export type Brief = z.infer<typeof Brief>;

const norm = (s: string) =>
  s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
const MIN_QUOTE = 8;
const isDate = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(+new Date(s));

/** Drops every statement whose quote is not, word for word, in the source it names. */
export function verify(d: Draft, sources: readonly Source[]): { draft: Draft; dropped: number } {
  const texts = new Map(sources.map((s) => [s.ref, norm(`${s.title} ${s.text}`)]));
  const holds = (s: Statement) => {
    const quote = norm(s.quote);
    return quote.length >= MIN_QUOTE && (texts.get(s.source)?.includes(quote) ?? false);
  };
  const draft = {
    summary: d.summary.filter(holds),
    steps: d.steps.filter(holds).map((s) => ({ ...s, due: s.due && isDate(s.due) ? s.due : null })),
    risks: d.risks.filter(holds),
  };
  const count = (x: Draft) => x.summary.length + x.steps.length + x.risks.length;
  return { draft, dropped: count(d) - count(draft) };
}

/** A rewritten brief may quote a little more or less of the same sentence. */
export const sameItem = (a: { source: string; quote: string }, b: { source: string; quote: string }) => {
  const [x, y] = [norm(a.quote), norm(b.quote)];
  return a.source === b.source && (x.includes(y) || y.includes(x));
};

/**
 * Email addresses and phone numbers add nothing to a brief, so they are not sent to the model. Dates and amounts stay.
 * Every repeat is capped, so a hostile email cannot make a pattern run for minutes.
 */
export const redact = (s: string) =>
  s
    .replace(/[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{1,200}/g, "[email]")
    .replace(/\+?\d[\d\s()-]{7,30}\d/g, (m) => (m.replace(/\D/g, "").length >= 9 ? "[number]" : m));

const MAX_EMAIL = 4_000;
const MAX_TOTAL = 120_000;
/** The newest sources that fit, oldest first. The rest are counted, so the page can say what was not read. */
export function fit(sources: readonly Source[]): Source[] {
  let left = MAX_TOTAL;
  const kept: Source[] = [];
  for (const s of [...sources].sort((a, b) => +b.at - +a.at)) {
    const text = s.side === "call" ? s.text : s.text.slice(0, MAX_EMAIL);
    if (text.length > left) break;
    left -= text.length;
    kept.push({ ...s, text });
  }
  return kept.reverse();
}

/** "15 Dec", in UTC. */
export const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
