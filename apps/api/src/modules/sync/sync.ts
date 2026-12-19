import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import type { ConnectionRepository, SyncJob } from "../connections/repository.js";
import { SourceError } from "./fetch.js";
import type { Gmail } from "./gmail.js";
import { MAX_RESULTS, type HubSpot } from "./hubspot.js";
import { isNoise, isUs, peopleOf, toMail } from "./mail.js";
import type { SyncRepository } from "./repository.js";

export interface SyncDeps {
  connections: Pick<ConnectionRepository, "synced" | "failed" | "release">;
  repo: SyncRepository;
  openGmail: (refreshToken: string) => Promise<Gmail>;
  openHubSpot: (token: string) => HubSpot;
  metrics: Metrics;
  log: { warn(obj: object, msg: string): void };
  intervalMs: number;
  backfillDays: number;
  /** Aborted at shutdown. */
  signal?: AbortSignal;
}

const PER_QUERY = 10;
const QUERIES_PER_RUN = 20;
const MAX_PER_QUERY = 300;
const PARALLEL = 5;
/** HubSpot's search can show a change a little late, so each sync looks back a few minutes. */
const OVERLAP_MS = 5 * 60_000;

/** Syncs one connection. A failed sync keeps what it stored and starts again from the old cursor. */
export async function syncConnection(job: SyncJob, d: SyncDeps): Promise<void> {
  try {
    const { cursor, more } = await d.metrics.track(job.kind, () => (job.kind === "gmail" ? syncGmail(job, d) : syncHubSpot(job, d)));
    d.metrics.syncs.inc({ kind: job.kind, status: "ok" });
    await d.connections.synced(job.id, cursor, more ? 0 : d.intervalMs);
  } catch (err) {
    if (d.signal?.aborted) return d.connections.release(job.id);
    if (!(err instanceof SourceError)) throw err;
    const refused = err.kind === "auth";
    d.metrics.syncs.inc({ kind: job.kind, status: refused ? "refused" : "failed" });
    d.log.warn({ err, connectionId: job.id }, refused ? "a credential was refused; syncing stopped" : "sync failed; it will be retried");
    await d.connections.failed(job.id, err.message, refused ? null : 30_000 + backoffMs(job.attempts) * 5);
  }
}

type Result = { cursor: string | null; more: boolean };

async function syncHubSpot(job: SyncJob, d: SyncDeps): Promise<Result> {
  const since = job.cursor ? Number(job.cursor) : 0;
  let last = since;
  let count = 0;
  let newContacts = false;
  for await (const page of d.openHubSpot(job.secret).deals(since ? new Date(since) : null)) {
    for (const deal of page) {
      newContacts = (await d.repo.upsertDeal(job.owner, job.id, deal)) || newContacts;
      last = Math.max(last, +deal.modifiedAt);
      count++;
    }
  }
  if (newContacts) await d.repo.wakeMailboxes(job.owner);
  // A full read means there may be more: go on from the last change, with no overlap, so it always moves forward.
  if (count >= MAX_RESULTS) return { cursor: String(last), more: true };
  return { cursor: last ? String(Math.max(since, last - OVERLAP_MS)) : null, more: false };
}

async function syncGmail(job: SyncJob, d: SyncDeps): Promise<Result> {
  const gmail = await d.openGmail(job.secret);
  // Colleagues listed as contacts are left out: their mail is not a conversation with the buyer.
  const wanted = new Set((await d.repo.contacts(job.owner)).filter((e) => !isUs(e, job.account)));
  const store = async (id: string) => {
    const m = await gmail.message(id, "full");
    const mail = m && !isNoise(m) ? toMail(m) : undefined;
    if (!mail?.people.some((p) => wanted.has(p))) return;
    if (await d.repo.saveMail(job.owner, job.id, mail, isUs(mail.from.email, job.account))) d.metrics.messages.inc();
  };

  // New mail first. Only the headers are read until a message turns out to involve a deal contact.
  const news = job.cursor ? await gmail.added(job.cursor) : "expired";
  let cursor: string;
  if (news === "expired") {
    await d.repo.forgetBackfills(job.id);
    cursor = (await gmail.profile()).historyId;
  } else {
    await each(news.ids, async (id) => {
      const head = await gmail.message(id, "metadata");
      if (head && !isNoise(head) && peopleOf(head).some((p) => wanted.has(p.email))) await store(id);
    });
    cursor = news.historyId;
  }

  // Then past mail with contacts this mailbox has not been searched for.
  const done = await d.repo.backfilled(job.id);
  const todo = [...wanted].filter((e) => !done.has(e));
  for (let i = 0; i < Math.min(todo.length, PER_QUERY * QUERIES_PER_RUN); i += PER_QUERY) {
    const group = todo.slice(i, i + PER_QUERY);
    await each(await gmail.search(group, d.backfillDays, MAX_PER_QUERY), store);
    await d.repo.markBackfilled(job.id, group);
  }
  return { cursor, more: todo.length > PER_QUERY * QUERIES_PER_RUN };
}

/** Runs a few at a time; stops at the first failure. */
async function each<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
}
