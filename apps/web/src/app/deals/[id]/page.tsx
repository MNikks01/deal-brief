import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AutoRefresh, Decide, NoteForm, Rewrite } from "@/app/forms";
import { Badge, NeedsKey } from "@/app/ui";
import { apiGet, configured, DealSchema, Id, type TimelineItem } from "@/lib/api";
import { day, money } from "@/lib/format";
import { box } from "@/lib/styles";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Deal" };
const soft = "text-zinc-600 dark:text-zinc-400";

/** Where a line came from: a link to the email or note, and the words it rests on. */
function Source({ at, quote }: { at: TimelineItem | undefined; quote: string | null }) {
  return (
    <p className={`text-xs ${soft}`}>
      {at ? (
        <a href={`#${at.ref}`} className="underline">
          {at.side === "call" ? at.title : at.who}, {day(at.at)}
        </a>
      ) : (
        "An older message"
      )}
      {quote ? <q className="ml-1 italic">{quote}</q> : null}
    </p>
  );
}

export default async function Deal({ params }: { params: Promise<{ id: string }> }) {
  if (!configured()) return <NeedsKey />;
  const id = Id.safeParse((await params).id);
  const d = id.success ? await apiGet(`/v1/deals/${id.data}`, DealSchema) : null;
  if (!d) notFound();
  const from = new Map(d.timeline.map((t) => [t.ref, t]));
  // The word rules show the sentence itself, so quoting it again would only repeat it.
  const quote = (q: string | null) => (d.brief?.by === "claude" ? q : null);
  return (
    <div className="space-y-6">
      <AutoRefresh seconds={d.updating ? 3 : 15} />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">{d.name}</h1>
          <p className={`text-sm ${soft}`}>
            {[money(d.amount, d.currency), d.stage, d.rep, d.closeDate ? `closes ${day(d.closeDate)}` : null].filter(Boolean).join(" · ")}
          </p>
        </div>
        <Rewrite id={d.id} updating={d.updating} />
      </header>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className={box} aria-labelledby="summary">
          <h2 id="summary" className="text-lg font-semibold">
            Where it stands
          </h2>
          <ul className="space-y-3 text-sm">
            {d.summary.map((s) => (
              <li key={`${s.source}${s.quote}`}>
                {s.text}
                <Source at={from.get(s.source)} quote={quote(s.quote)} />
              </li>
            ))}
            {d.summary.length === 0 ? (
              <li className={soft}>{d.brief ? "No emails or call notes yet." : "The first brief is being written."}</li>
            ) : null}
          </ul>
          {d.brief ? (
            <p className={`text-xs ${soft}`}>
              {d.brief.by === "claude" ? "Written by Claude" : "Picked out by word rules"} from {d.brief.read} of {d.brief.total} emails and
              notes.
              {d.brief.dropped ? ` ${d.brief.dropped} left out: the quote was not in the source.` : ""}
            </p>
          ) : null}
        </section>

        <section className={box} aria-labelledby="risks">
          <h2 id="risks" className="text-lg font-semibold">
            Risks
          </h2>
          <ul className="space-y-3 text-sm">
            {d.risks.map((r) => (
              <li key={`${r.kind}${r.source}`} className={`flex items-start justify-between gap-3 ${r.dismissed ? "opacity-60" : ""}`}>
                <div>
                  <Badge tone={r.dismissed ? "neutral" : r.severity === "high" ? "bad" : "warn"}>{r.severity}</Badge> {r.text}
                  {r.source ? (
                    <Source at={from.get(r.source)} quote={r.quote} />
                  ) : (
                    <p className={`text-xs ${soft}`}>From dates and counts</p>
                  )}
                </div>
                {r.source && r.quote ? (
                  <Decide id={d.id} item="risk" source={r.source} quote={r.quote} done={r.dismissed} about={r.text} />
                ) : null}
              </li>
            ))}
            {d.risks.length === 0 ? <li className={soft}>None found.</li> : null}
          </ul>
        </section>
      </div>

      <section className={box} aria-labelledby="steps">
        <h2 id="steps" className="text-lg font-semibold">
          Next steps
        </h2>
        <ul className="divide-y divide-zinc-200 text-sm dark:divide-zinc-800">
          {d.steps.map((s) => (
            <li key={`${s.source}${s.quote}`} className="flex items-start justify-between gap-3 py-2">
              <div>
                <Badge tone="neutral">{s.owner === "us" ? "We owe" : "Buyer owes"}</Badge>{" "}
                <span className={s.done ? "line-through opacity-60" : ""}>{s.text}</span>
                {s.due ? (
                  <span className={s.overdue && !s.done ? "font-medium text-red-700 dark:text-red-400" : soft}>
                    {" "}
                    {s.overdue && !s.done ? "Was due" : "Due"} {day(s.due)}
                  </span>
                ) : null}
                <Source at={from.get(s.source)} quote={quote(s.quote)} />
              </div>
              <Decide id={d.id} item="step" source={s.source} quote={s.quote} done={s.done} about={s.text} />
            </li>
          ))}
          {d.steps.length === 0 ? <li className={soft}>Nothing open.</li> : null}
        </ul>
      </section>

      <section aria-labelledby="timeline" className="space-y-3">
        <h2 id="timeline" className="text-lg font-semibold">
          Emails and calls
        </h2>
        <p className={`text-sm ${soft}`}>
          Contacts: {d.contacts.map((c) => `${c.name ?? c.email}${c.wrote ? "" : " (has not written)"}`).join(", ") || "none in HubSpot"}
        </p>
        <ol className="space-y-3">
          {d.timeline.map((t) => (
            <li key={t.ref} id={t.ref} className={`${box} scroll-mt-4 target:border-amber-500 target:bg-amber-50 dark:target:bg-amber-950`}>
              <p className="text-sm">
                <Badge tone={t.side === "buyer" ? "good" : "neutral"}>
                  {t.side === "buyer" ? "Buyer" : t.side === "us" ? "Us" : "Call"}
                </Badge>{" "}
                <span className="font-medium">{t.side === "call" ? t.title : t.who}</span>{" "}
                <span className={soft}>
                  {day(t.at)}
                  {t.side === "call" ? "" : ` · ${t.title}`}
                </span>
              </p>
              <p className="max-h-60 overflow-y-auto text-sm break-words whitespace-pre-wrap">{t.text}</p>
            </li>
          ))}
        </ol>
      </section>
      <NoteForm id={d.id} />
    </div>
  );
}
