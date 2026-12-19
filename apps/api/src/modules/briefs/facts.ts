import { day, type WORD_RISKS } from "./brief.js";

export interface DealFacts {
  stage: string;
  stageSince: Date | null;
  closeDate: string | null;
  createdAt: Date;
  /** The buyer's last message and ours. */
  lastInAt: Date | null;
  lastOutAt: Date | null;
  /** How many different people at the buyer have written. */
  buyers: number;
  /** Times the close date moved later since we began watching. */
  closePushes: number;
  /** The earliest date we promised something by, of the steps still open. */
  oldestPromise: string | null;
}
export type FactRisk =
  "no_contact" | "we_owe_reply" | "buyer_silent" | "one_contact" | "close_passed" | "close_moved" | "stage_stuck" | "promise_overdue";
export type Severity = "high" | "medium";
export interface Risk {
  kind: FactRisk | (typeof WORD_RISKS)[number];
  severity: Severity;
  text: string;
}
export const WORD_SEVERITY: Record<(typeof WORD_RISKS)[number], Severity> = {
  champion_left: "high",
  budget: "high",
  competitor: "medium",
  approval: "medium",
  timing: "medium",
  doubt: "medium",
};

const days = (from: Date, now: Date) => Math.floor((+now - +from) / 86_400_000);
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Flags that come from dates and counts, not from anyone's words. Worked out when read, because silence grows by itself. */
export function factRisks(d: DealFacts, now: Date): Risk[] {
  const risks: Risk[] = [];
  const flag = (kind: FactRisk, severity: Severity, text: string) => void risks.push({ kind, severity, text });
  const today = now.toISOString().slice(0, 10);

  if (!d.lastInAt && !d.lastOutAt) {
    if (days(d.createdAt, now) >= 7) flag("no_contact", "high", "No email with this deal's contacts");
  } else if (d.lastInAt && (!d.lastOutAt || d.lastInAt > d.lastOutAt)) {
    const n = days(d.lastInAt, now);
    if (n >= 2) flag("we_owe_reply", n >= 4 ? "high" : "medium", `The buyer wrote ${plural(n, "day")} ago and has had no answer`);
  } else if (d.lastOutAt) {
    const n = days(d.lastOutAt, now);
    if (n >= 7) flag("buyer_silent", n >= 14 ? "high" : "medium", `No reply from the buyer for ${plural(n, "day")}`);
  }
  if (d.oldestPromise && d.oldestPromise < today)
    flag("promise_overdue", "high", `Something we owe was due ${day(new Date(d.oldestPromise))}`);
  if (d.closeDate && d.closeDate < today) flag("close_passed", "high", `The close date, ${day(new Date(d.closeDate))}, has passed`);
  if (d.closePushes >= 2)
    flag("close_moved", d.closePushes >= 3 ? "high" : "medium", `The close date has moved back ${d.closePushes} times`);
  if (d.buyers === 1 && days(d.createdAt, now) >= 14) flag("one_contact", "medium", "Only one person at the buyer has written");
  if (d.stageSince && days(d.stageSince, now) >= 30)
    flag("stage_stuck", "medium", `In ${d.stage} for ${plural(days(d.stageSince, now), "day")}`);
  return risks;
}
