import type { Metadata } from "next";
import { disconnect } from "@/app/actions";
import { AutoRefresh, ConnectForm } from "@/app/forms";
import { Badge, Empty, NeedsKey, Table, Td } from "@/app/ui";
import { apiGet, configured, ConnectionListSchema } from "@/lib/api";
import { ago } from "@/lib/format";
import { quiet } from "@/lib/styles";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connections" };
const STATUS = {
  ok: { tone: "good", text: "Connected" },
  retrying: { tone: "warn", text: "Retrying" },
  reconnect: { tone: "bad", text: "Needs a new credential" },
} as const;

export default async function Connections() {
  if (!configured()) return <NeedsKey />;
  const { connections } = (await apiGet("/v1/connections", ConnectionListSchema)) ?? { connections: [] };
  const now = Date.now();
  return (
    <div className="space-y-6">
      <AutoRefresh seconds={5} />
      <h1 className="text-2xl font-semibold">Connections</h1>
      <Table
        head={["Source", "Account", "Status", "Last synced", ""]}
        {...(connections.length ? {} : { empty: <Empty cols={5}>Nothing is connected yet.</Empty> })}
      >
        {connections.map((c) => (
          <tr key={c.id}>
            <Td>{c.kind === "gmail" ? "Gmail" : "HubSpot"}</Td>
            <Td>{c.account}</Td>
            <Td>
              <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].text}</Badge>
              {c.error ? <p className="text-xs text-zinc-600 dark:text-zinc-400">{c.error}</p> : null}
            </Td>
            <Td>{c.lastSyncedAt ? ago(c.lastSyncedAt, now) : "Not yet"}</Td>
            <Td className="text-right">
              <details>
                <summary className="cursor-pointer text-xs">Disconnect</summary>
                <form action={disconnect} className="mt-2 space-y-2">
                  <p className="text-xs">
                    {c.kind === "gmail" ? "This deletes the emails read from this mailbox." : "This deletes its deals, notes and briefs."}
                  </p>
                  <input type="hidden" name="id" value={c.id} />
                  <button className={quiet}>Disconnect {c.account}</button>
                </form>
              </details>
            </Td>
          </tr>
        ))}
      </Table>
      <div className="grid gap-6 lg:grid-cols-2">
        <ConnectForm
          kind="hubspot"
          name="HubSpot"
          label="Private app token"
          help="Read access to deals, contacts and owners. Deals and their contacts decide which emails are read."
        />
        <ConnectForm
          kind="gmail"
          name="Gmail"
          label="Refresh token"
          help="Read-only access (gmail.readonly) to one mailbox. Only emails with a deal's contacts are stored."
        />
      </div>
    </div>
  );
}
