import Link from "next/link";
import { apiGet, configured, DealListSchema, type DealSummary } from "@/lib/api";
import { ago, day, money } from "@/lib/format";
import { AutoRefresh } from "./forms";
import { Badge, Empty, NeedsKey, Table, Td } from "./ui";

export const dynamic = "force-dynamic";
const PAGE = 20;

function Row({ d, now }: { d: DealSummary; now: number }) {
  const risks = d.risks.filter((r) => !r.dismissed);
  const next = d.steps.find((s) => !s.done && s.owner === "us");
  return (
    <tr>
      <Td className="min-w-52">
        <Link href={`/deals/${d.id}`} className="font-medium underline-offset-2 hover:underline">
          {d.name}
        </Link>
        <p className="text-xs text-zinc-600 dark:text-zinc-400">
          {d.stage}
          {d.rep ? ` · ${d.rep}` : ""}
        </p>
      </Td>
      <Td className="tabular-nums">{money(d.amount, d.currency)}</Td>
      <Td className="whitespace-nowrap">{d.closeDate ? day(d.closeDate) : "—"}</Td>
      <Td className="whitespace-nowrap">{d.lastInAt ? ago(d.lastInAt, now) : "Never"}</Td>
      <Td className="min-w-64">
        <ul className="space-y-1">
          {risks.slice(0, 3).map((r) => (
            <li key={`${r.kind}${r.source}`}>
              <Badge tone={r.severity === "high" ? "bad" : "warn"}>{r.text}</Badge>
            </li>
          ))}
          {risks.length > 3 ? <li className="text-xs text-zinc-600 dark:text-zinc-400">and {risks.length - 3} more</li> : null}
          {risks.length === 0 ? <li className="text-zinc-600 dark:text-zinc-400">{d.brief ? "None found" : "Not read yet"}</li> : null}
        </ul>
      </Td>
      <Td className="min-w-56">
        {next ? (
          <>
            {next.text}
            {next.due ? <span className={next.overdue ? "text-red-700 dark:text-red-400" : ""}> (by {day(next.due)})</span> : null}
          </>
        ) : (
          "—"
        )}
      </Td>
    </tr>
  );
}

export default async function Deals({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  if (!configured()) return <NeedsKey />;
  const page = Math.max(1, Math.min(1000, Number.parseInt((await searchParams).page ?? "1", 10) || 1));
  const data = await apiGet(`/v1/deals?limit=${PAGE}&offset=${(page - 1) * PAGE}`, DealListSchema);
  const { deals, total } = data ?? { deals: [], total: 0 };
  const now = Date.now();
  return (
    <div className="space-y-6">
      <AutoRefresh seconds={10} />
      <h1 className="text-2xl font-semibold">Open deals</h1>
      <Table
        head={["Deal", "Amount", "Close date", "Buyer last wrote", "Risks", "What we owe next"]}
        {...(deals.length
          ? {}
          : {
              empty: (
                <Empty cols={6}>
                  No open deals yet.{" "}
                  <Link href="/connections" className="underline">
                    Connect HubSpot and Gmail
                  </Link>
                </Empty>
              ),
            })}
      >
        {deals.map((d) => (
          <Row key={d.id} d={d} now={now} />
        ))}
      </Table>
      <nav aria-label="Pages" className="flex gap-4 text-sm">
        {page > 1 ? <Link href={`/?page=${page - 1}`}>Previous</Link> : null}
        {page * PAGE < total ? <Link href={`/?page=${page + 1}`}>Next</Link> : null}
      </nav>
    </div>
  );
}
