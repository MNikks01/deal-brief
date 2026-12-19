import { day, type Draft, type Source, type Statement, type Step, type WordRisk } from "./brief.js";

const DAY = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** "by Friday", "tomorrow", "12 January", "Jan 12", "2027-01-12", read from the day it was written. */
export function dueDate(text: string, at: Date): string | null {
  const t = text.toLowerCase();
  const full = /\b(\d{4}-\d\d-\d\d)\b/.exec(t)?.[1];
  if (full && !Number.isNaN(+new Date(full))) return full;
  const month = `(${MONTHS.join("|")})[a-z]*`;
  const dm = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${month}\\b`).exec(t);
  const md = new RegExp(`\\b${month} (\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(t);
  const [day, name] = dm ? [dm[1], dm[2]] : md ? [md[2], md[1]] : [];
  if (day && name && Number(day) >= 1 && Number(day) <= 31) {
    const on = (year: number) => Date.UTC(year, MONTHS.indexOf(name), Number(day));
    // "12 January" written in December is next year's.
    const year = at.getUTCFullYear();
    return iso(on(year) < +at - 60 * DAY ? on(year + 1) : on(year));
  }
  if (/\btomorrow\b/.test(t)) return iso(+at + DAY);
  if (/\b(today|end of day|eod)\b/.test(t)) return iso(+at);
  const weekday = WEEKDAYS.findIndex((d) => new RegExp(`\\b(by|on|before|this|next) ${d}\\b`).test(t));
  if (weekday !== -1) return iso(+at + ((weekday - at.getUTCDay() + 7) % 7 || 7) * DAY);
  return null;
}

const sentences = (text: string) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && s.length <= 400);
const GREETING = /^(hi|hello|hey|dear|thanks|thank you|best|regards|cheers|hope )/i;

const ACT =
  "(?:send|share|get back|follow up|check|confirm|set up|schedule|book|review|loop in|introduce|prepare|put together|update|forward|arrange|organi[sz]e|sign|provide|draft|come back|circle back)";
const PROMISE = new RegExp(`\\b(?:i|we)(?:'ll|’ll| will| can| am going to| are going to) (?:\\w+ ){0,2}${ACT}\\b`, "i");
const REQUEST = new RegExp(`\\b(?:(?:could|can|would|will) (?:you|your team)|please) (?:\\w+ ){0,2}${ACT}\\b`, "i");
const NOTED = /^\W*(?:next steps?|action(?: item)?s?|to ?do)\s*[:–-]\s*(.{8,})$/i;

const RISKS: [WordRisk["kind"], string, RegExp][] = [
  [
    "champion_left",
    "Your contact may be leaving or has moved on",
    /\b(leaving the company|last day|no longer (?:with|at)|moving on from|new role|taking over from)\b/i,
  ],
  [
    "budget",
    "Budget is in question",
    /\b(budget (?:(?:is|was|has been|got) )?(?:cut|frozen|tight|on hold)|no budget|over budget|too expensive|(?:price|cost) is (?:too )?high|cheaper|spending freeze)\b/i,
  ],
  [
    "competitor",
    "Another vendor is being considered",
    /\b(other vendors?|another vendor|competitors?|alternatives?|also (?:looking at|evaluating|talking to)|comparing (?:you|this))\b/i,
  ],
  [
    "approval",
    "It still needs a legal, security or procurement sign-off",
    /\b(legal (?:team|review)|security (?:review|questionnaire|team)|procurement|infosec|soc ?2|dpa|board approval)\b/i,
  ],
  [
    "timing",
    "The buyer may be slowing down",
    /\b(push(?:ed|ing)? (?:this|it|back)|postpone|on hold|delay(?:ed)?|next quarter|next year|not a priority|revisit|after the holidays)\b/i,
  ],
  [
    "doubt",
    "The buyer raised a concern",
    /\b(concern(?:ed|s)?|worried|not (?:sure|convinced)|hesitant|missing (?:feature|integration)|deal ?breaker)\b/i,
  ],
];

const clip = (s: string) => (s.length > 220 ? `${s.slice(0, 217)}...` : s);

/**
 * The brief when Claude is off or failing: sentences picked by wording, never rewritten. A promise or request in an email
 * is open until the side that owes it writes again; one in a call note is open until someone marks it done.
 */
export function ruleDraft(sources: readonly Source[]): Draft {
  const summary: Statement[] = [];
  const pick = (s: Source | undefined, label: string) => {
    const line = s && sentences(s.text).find((x) => !GREETING.test(x));
    if (s && line) summary.push({ text: `${label}, ${day(s.at)}: ${clip(line)}`, source: s.ref, quote: line });
  };
  const last = (side: Source["side"]) => sources.findLast((s) => s.side === side);
  const buyer = last("buyer");
  pick(buyer, buyer?.who ?? "Buyer");
  pick(last("call"), "Last call");
  pick(last("us"), "We wrote");

  const steps: Step[] = [];
  const risks = new Map<WordRisk["kind"], WordRisk>();
  for (const [i, s] of sources.entries()) {
    for (const line of sentences(s.text)) {
      const base = { text: clip(line), source: s.ref, quote: line, due: dueDate(line, s.at) };
      if (s.side === "call") {
        const noted = NOTED.exec(line)?.[1];
        if (noted) steps.push({ ...base, text: clip(noted), owner: "us" });
      } else {
        const other = s.side === "us" ? "buyer" : "us";
        const owner = REQUEST.test(line) ? other : PROMISE.test(line) ? s.side : undefined;
        if (owner && !sources.slice(i + 1).some((later) => later.side === owner)) steps.push({ ...base, owner });
      }
      if (s.side === "us") continue;
      // The latest mention of each kind.
      for (const [kind, text, re] of RISKS) if (re.test(line)) risks.set(kind, { kind, text, source: s.ref, quote: line });
    }
  }
  return { summary, steps: steps.slice(-12), risks: [...risks.values()] };
}
