import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ClaudeLlm, noLlm } from "./modules/llm/claude.js";
import { BriefRepository } from "./modules/briefs/repository.js";
import { writeBrief } from "./modules/briefs/write.js";
import { ConnectionRepository } from "./modules/connections/repository.js";
import { SourceError } from "./modules/sync/fetch.js";
import { SyncRepository } from "./modules/sync/repository.js";
import { sources } from "./modules/sync/sources.js";
import { syncConnection } from "./modules/sync/sync.js";
import { SecretBox } from "./lib/secrets.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(config, log, "deal-brief-worker");
await migrate(pool);
const metrics = createMetrics();
const stop = new AbortController();
const connections = new ConnectionRepository(pool, new SecretBox(config.SECRET_KEY));
const briefs = new BriefRepository(pool);
const llm = config.ANTHROPIC_API_KEY ? new ClaudeLlm(config.ANTHROPIC_API_KEY, config.MODEL, config.LLM_TIMEOUT_MS) : noLlm;
if (!llm.enabled) log.warn("ANTHROPIC_API_KEY is not set: word rules write the briefs");
const { openGmail, openHubSpot } = sources(config, stop.signal);
if (!openGmail) log.warn("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set: mailboxes are not synced");
const syncDeps = {
  connections,
  repo: new SyncRepository(pool, config.BRIEF_DELAY_MS),
  openGmail: openGmail ?? (() => Promise.reject(new SourceError("Gmail is not configured on this server", "retry"))),
  openHubSpot,
  metrics,
  log,
  intervalMs: config.SYNC_INTERVAL_MS,
  backfillDays: config.BACKFILL_DAYS,
  signal: stop.signal,
};
const briefDeps = { repo: briefs, llm, metrics, log, maxAttempts: config.JOB_MAX_ATTEMPTS, signal: stop.signal };
// A lease outlives the slowest job: a first read of a busy mailbox, or a model call with the SDK's 2 retries. Both can
// run twice safely, so a job whose worker died is simply done again.
const syncLeaseMs = 15 * 60_000;
const briefLeaseMs = config.LLM_TIMEOUT_MS * 3 + 30_000;

let lastLoop = Date.now();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming and interrupt in-flight jobs; each puts itself back in the queue. Then release resources.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

function start(p: Promise<void>, what: object) {
  const tracked = p
    .catch((err: unknown) => log.error({ err, ...what }, "job failed to record; it will be retried after its lease"))
    .finally(() => {
      inFlight.delete(tracked);
      wake(); // a slot is free: claim the next job now rather than at the next poll
    });
  inFlight.add(tracked);
}

let wake = () => {};
let lastBacklog = 0;

async function tick() {
  // Briefs first: they are short, and a first sync of a busy mailbox is not.
  const free = config.WORKER_CONCURRENCY - inFlight.size;
  const due = free > 0 ? await briefs.claim(free, briefLeaseMs) : [];
  for (const b of due) start(writeBrief(b, briefDeps), { dealId: b.dealId });
  // Syncs never take the last slot, so a slow mailbox cannot hold up the briefs.
  const left = config.WORKER_CONCURRENCY - inFlight.size - 1;
  const jobs = left > 0 ? await connections.claim(left, syncLeaseMs) : [];
  for (const j of jobs) start(syncConnection(j, syncDeps), { connectionId: j.id });
  // Queue counts run once per poll interval, not once per claim.
  if (Date.now() - lastBacklog >= config.POLL_INTERVAL_MS) {
    lastBacklog = Date.now();
    const [sync, brief] = await Promise.all([connections.backlog(), briefs.backlog()]);
    metrics.queueBacklog.set({ queue: "sync" }, sync);
    metrics.queueBacklog.set({ queue: "brief" }, brief);
  }
  return due.length + jobs.length;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    // Poll again straight away while there is work and spare capacity.
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    // Sleep until the poll interval passes, a job finishes, or shutdown starts.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", done);
      wake = done;
    });
  }
}

loopDone = loop();
await loopDone;
