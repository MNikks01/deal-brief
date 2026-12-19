import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig, type Config } from "../../src/config.js";
import { FakeSources, type FakeDeal, type FakeMail } from "../../src/dev/fake.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { SecretBox } from "../../src/lib/secrets.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import type { Draft } from "../../src/modules/briefs/brief.js";
import { BriefRepository } from "../../src/modules/briefs/repository.js";
import { writeBrief } from "../../src/modules/briefs/write.js";
import { ConnectionRepository } from "../../src/modules/connections/repository.js";
import { LlmError, noLlm, type BriefRequest, type Llm } from "../../src/modules/llm/claude.js";
import { Gmail } from "../../src/modules/sync/gmail.js";
import { HubSpot } from "../../src/modules/sync/hubspot.js";
import { SyncRepository } from "../../src/modules/sync/repository.js";
import { syncConnection } from "../../src/modules/sync/sync.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `dealbrief_test_${process.pid}_${Date.now()}`;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const MAYA = "maya@north.example";
const JON = "jon@north.example";
const PRIYA = "priya@acme.example";
const TOKENS = { maya: "refresh-maya-1", jon: "refresh-jon-1", hubspot: "hubspot-token-1" };

interface DealView {
  id: number;
  name: string;
  amount: string | null;
  stage: string;
  rep: string | null;
  updating: boolean;
  brief: { by: string; dropped: number; read: number; total: number } | null;
  summary: { text: string; source: string; quote: string }[];
  steps: { text: string; owner: string; due: string | null; source: string; quote: string; done: boolean; overdue: boolean }[];
  risks: { kind: string; source: string | null; quote: string | null; dismissed: boolean }[];
  contacts: { email: string; wrote: boolean }[];
  timeline: { ref: string; side: string; who: string; title: string; text: string }[];
}

describe.skipIf(!adminUrl)("deal briefs (Postgres, fake Google and HubSpot)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let server: Server;
  let fake: FakeSources;
  let config: Config;
  let app: ReturnType<typeof buildApp>;
  let key: string;
  let otherKey: string;

  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const send = (method: "POST" | "PUT" | "DELETE", url: string, payload: object = {}, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method, url, headers: { ...auth(k), ...headers }, payload });
  const get = (url: string, k = key) => inject(app, { url, headers: auth(k) });
  const list = async (k = key) => (await get("/v1/deals", k)).json() as { deals: DealView[]; total: number };
  const deal = async (id: number) => (await get(`/v1/deals/${id}`)).json() as DealView;

  const connections = () => new ConnectionRepository(pool, new SecretBox(config.SECRET_KEY));
  /** What the worker does: sync everything due, then write every brief due. */
  const sync = async (signal?: AbortSignal) => {
    const common = { timeoutMs: 2_000, retryDelayMs: 0, ...(signal ? { signal } : {}) };
    for (const job of await connections().claim(50, 60_000))
      await syncConnection(job, {
        connections: connections(),
        repo: new SyncRepository(pool, 0),
        openGmail: (t) =>
          Gmail.open(t, {
            ...common,
            clientId: "id",
            clientSecret: "secret",
            baseUrl: config.GMAIL_BASE_URL,
            tokenUrl: config.GOOGLE_TOKEN_URL,
          }),
        openHubSpot: (t) => new HubSpot(t, { ...common, baseUrl: config.HUBSPOT_BASE_URL }),
        metrics: createMetrics(),
        log: { warn() {} },
        intervalMs: 0,
        backfillDays: 90,
        ...(signal ? { signal } : {}),
      });
  };
  const write = async (llm: Llm = noLlm, signal?: AbortSignal) => {
    const repo = new BriefRepository(pool);
    for (const job of await repo.claim(100, 60_000))
      await writeBrief(job, {
        repo,
        llm,
        metrics: createMetrics(),
        log: { warn() {} },
        maxAttempts: 2,
        random: () => 0,
        ...(signal ? { signal } : {}),
      });
  };
  const connect = async (...which: (keyof typeof TOKENS)[]) => {
    for (const w of which)
      expect(
        (w === "hubspot"
          ? await send("PUT", "/v1/connections/hubspot", { token: TOKENS[w] })
          : await send("PUT", "/v1/connections/gmail", { refreshToken: TOKENS[w] })
        ).statusCode,
      ).toBe(200);
  };
  const mail = (m: Partial<FakeMail>): FakeMail => ({
    boxes: [MAYA],
    from: `Priya Rao <${PRIYA}>`,
    to: MAYA,
    subject: "Proposal",
    text: "We need this live before March.",
    at: ago(3),
    ...m,
  });
  const addDeal = (d: Partial<FakeDeal> = {}) => {
    const full: FakeDeal = {
      id: "9001",
      name: "Acme rollout",
      amount: "84000",
      stage: "demo",
      stageSince: ago(5),
      owner: "71",
      closeDate: ago(-30),
      createdAt: ago(20),
      contacts: ["201"],
      modifiedAt: ago(1),
      ...d,
    };
    fake.deals.set(full.id, full);
    return full;
  };
  const count = async (table: "messages" | "notes" | "deals") =>
    (
      await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE ${table === "notes" ? "true" : "api_key_id = (SELECT max(id) - 1 FROM api_keys)"}`,
      )
    ).rows[0]!.n;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    await Promise.all([migrate(pool), migrate(pool)]); // concurrent starts must not clash
    fake = new FakeSources();
    server = await new Promise<Server>((resolve) => {
      const s = fake.app().listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config = loadConfig({
      DATABASE_URL: url.toString(),
      SECRET_KEY: Buffer.alloc(32, 3).toString("base64"),
      LOG_LEVEL: "silent",
      RATE_LIMIT_PER_MINUTE: "10000",
      CONNECT_RATE_LIMIT_PER_MINUTE: "1000",
      BRIEF_RATE_LIMIT_PER_MINUTE: "1000",
      GOOGLE_CLIENT_ID: "id",
      GOOGLE_CLIENT_SECRET: "secret",
      GOOGLE_TOKEN_URL: `${base}/token`,
      GMAIL_BASE_URL: base,
      HUBSPOT_BASE_URL: base,
    });
    app = buildApp({ config, pool });
    fake.mailboxes.set(TOKENS.maya, MAYA).set(TOKENS.jon, JON);
    fake.hubspotTokens.add(TOKENS.hubspot);
    fake.stages.set("demo", "Demo done").set("proposal", "Proposal sent");
    fake.owners.set("71", "Maya Lindqvist");
    fake.contacts.set("201", { email: PRIYA, first: "Priya", last: "Rao" });
    fake.contacts.set("202", { email: "daniel@acme.example", first: "Daniel", last: "Costa" });
  });
  // Every test is a new team, with its own data at Google and HubSpot.
  beforeEach(async () => {
    const keys = new ApiKeyRepository(pool);
    await pool.query("UPDATE connections SET status = 'reconnect'"); // earlier teams' connections are no longer due
    await pool.query("UPDATE deals SET brief_after = NULL");
    key = await keys.create("team");
    otherKey = await keys.create("other");
    fake.reset();
  });
  afterAll(async () => {
    server.close();
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });

  it("goes from two connections to a brief whose every line can be traced to an email", async () => {
    addDeal();
    fake.addMail(
      mail({ at: ago(6) }),
      mail({
        from: `Maya <${MAYA}>`,
        to: PRIYA,
        text: `I'll send the security pack for order 428129992 by ${ago(2).toISOString().slice(0, 10)}.`,
        at: ago(4),
      }),
      mail({ from: "Payroll <pay@north.example>", subject: "Payslip", text: "Private." }),
    );
    await connect("hubspot", "maya");
    await sync();
    await sync(); // the mailbox may have been read before the deals were known
    await write();

    const { deals, total } = await list();
    expect(total).toBe(1);
    expect(deals[0]).toMatchObject({
      name: "Acme rollout",
      amount: "84000.00",
      stage: "Demo done",
      rep: "Maya Lindqvist",
      updating: false,
    });
    const d = await deal(deals[0]!.id);
    expect(d.brief).toMatchObject({ by: "rules", dropped: 0, read: 2, total: 2 });
    expect(d.steps).toEqual([expect.objectContaining({ owner: "us", overdue: true, done: false })]);
    expect(d.risks.map((r) => r.kind)).toEqual(["promise_overdue", "one_contact"]);
    const texts = new Map(d.timeline.map((t) => [t.ref, t.text]));
    for (const s of [...d.summary, ...d.steps]) expect(texts.get(s.source)).toContain(s.quote);
    expect(d.contacts).toEqual([{ email: PRIYA, name: "Priya Rao", wrote: true }]);
    // Mail that has nothing to do with a deal is not stored.
    expect(await count("messages")).toBe(2);
  });

  it("reads only headers of new mail that is not about a deal, and picks up new mail that is", async () => {
    addDeal();
    await connect("hubspot", "maya");
    await sync();
    await sync();
    fake.calls.length = 0;
    fake.addMail(
      mail({ from: "Friend <friend@elsewhere.example>", text: "Dinner?" }),
      mail({ text: "Our security team has questions.", at: new Date() }),
      mail({ text: "I am away until Monday.", headers: { "Auto-Submitted": "auto-replied" } }),
      mail({ text: "Half written", labels: ["DRAFT"] }),
    );
    await sync();
    expect(await count("messages")).toBe(1);
    // 4 header reads and 1 full read.
    expect(fake.calls.filter((c) => c.includes("/messages/"))).toHaveLength(5);
    fake.calls.length = 0;
    await sync();
    expect(fake.calls.filter((c) => c.includes("/messages"))).toHaveLength(0);
  });

  it("stores a mail that two colleagues received once, and reads everything again when Gmail's history has expired", async () => {
    addDeal();
    fake.addMail(mail({ boxes: [MAYA, JON], cc: JON }));
    await connect("hubspot", "maya", "jon");
    await sync();
    await sync();
    expect(await count("messages")).toBe(1);
    fake.addMail(mail({ text: "Arrived while the history was lost.", at: ago(1) }));
    fake.oldestHistory = Number.MAX_SAFE_INTEGER;
    await sync();
    expect(await count("messages")).toBe(2);
  });

  it("reads a contact's past mail when they are added to a deal later", async () => {
    addDeal();
    fake.addMail(mail({ from: "Daniel Costa <daniel@acme.example>", text: "I run IT here.", at: ago(8) }));
    await connect("hubspot", "maya");
    await sync();
    await sync();
    expect(await count("messages")).toBe(0);
    addDeal({ contacts: ["201", "202"], modifiedAt: new Date() });
    await sync();
    await sync();
    expect(await count("messages")).toBe(1);
  });

  it("notices a close date that keeps slipping, stage changes and a closed deal", async () => {
    const d = addDeal();
    await connect("hubspot");
    await sync();
    for (const days of [10, 20]) {
      fake.deals.set(d.id, { ...d, stage: "proposal", closeDate: new Date(+d.closeDate + days * DAY), modifiedAt: new Date() });
      await sync();
    }
    await write();
    const { deals } = await list();
    expect(deals[0]).toMatchObject({ stage: "Proposal sent" });
    expect(deals[0]!.risks.map((r) => r.kind)).toContain("close_moved");
    const changes = await pool.query("SELECT field FROM deal_changes WHERE deal_id = $1 ORDER BY id", [deals[0]!.id]);
    expect(changes.rows).toEqual([{ field: "stage" }, { field: "close_date" }, { field: "close_date" }]);
    fake.deals.set(d.id, { ...d, closed: true, modifiedAt: new Date() });
    await sync();
    expect((await list()).total).toBe(0);
  });

  it("uses Claude's brief, sends it no addresses, and leaves out a statement that is not in its source", async () => {
    addDeal();
    fake.addMail(mail({ text: "We need this live before March. Write to me at priya@acme.example." }));
    await connect("hubspot", "maya");
    await sync();
    await sync();
    const requests: BriefRequest[] = [];
    const claude: Llm = {
      enabled: true,
      brief: (r) => {
        requests.push(r);
        const source = r.sources[0]!.ref;
        const draft: Draft = {
          summary: [
            { text: "They want to be live before March.", source, quote: "live before March" },
            { text: "The CFO has approved it.", source, quote: "the CFO has approved it" },
          ],
          steps: [],
          risks: [{ kind: "budget", text: "Invented", source: "m999999", quote: "live before March" }],
        };
        return Promise.resolve(draft);
      },
    };
    await write(claude);
    const { deals } = await list();
    expect(deals[0]).toMatchObject({ brief: { by: "claude", dropped: 2 }, summary: [{ text: "They want to be live before March." }] });
    expect(deals[0]!.risks.filter((r) => r.source)).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain(PRIYA);
  });

  it("retries a busy model, then falls back to the word rules", async () => {
    addDeal();
    fake.addMail(mail({}));
    await connect("hubspot", "maya");
    await sync();
    await sync();
    let calls = 0;
    const busy: Llm = { enabled: true, brief: () => (calls++, Promise.reject(new LlmError("model rate limited", true))) };
    await write(busy);
    expect((await list()).deals[0]).toMatchObject({ brief: null, updating: true });
    await write(busy);
    expect(calls).toBe(2);
    expect((await list()).deals[0]).toMatchObject({ brief: { by: "rules" }, updating: false });
  });

  it("never saves a brief written before newer mail arrived", async () => {
    addDeal();
    fake.addMail(mail({}));
    await connect("hubspot", "maya");
    await sync();
    await sync();
    const slow: Llm = {
      enabled: true,
      brief: async () => {
        fake.addMail(mail({ text: "Actually, please stop the order.", at: new Date() }));
        await sync();
        return { summary: [], steps: [], risks: [] };
      },
    };
    await write(slow);
    expect((await list()).deals[0]).toMatchObject({ brief: null, updating: true });
    await write();
    expect((await list()).deals[0]!.brief).toMatchObject({ read: 2 });
  });

  it("keeps a step done and a flag dismissed when the brief is rewritten, and can undo it", async () => {
    addDeal();
    fake.addMail(mail({ text: "We are also looking at Routewise. Can you send the price list?" }));
    await connect("hubspot", "maya");
    await sync();
    await sync();
    await write();
    const id = (await list()).deals[0]!.id;
    const { steps, risks } = await deal(id);
    const step = { item: "step", source: steps[0]!.source, quote: steps[0]!.quote };
    const risk = risks.find((r) => r.kind === "competitor")!;
    expect((await send("PUT", `/v1/deals/${id}/decisions`, { ...step, done: true })).statusCode).toBe(204);
    expect(
      (await send("PUT", `/v1/deals/${id}/decisions`, { item: "risk", source: risk.source, quote: risk.quote, done: true })).statusCode,
    ).toBe(204);
    expect((await send("POST", `/v1/deals/${id}/brief`)).statusCode).toBe(202);
    await write();
    const after = await deal(id);
    expect(after.steps[0]).toMatchObject({ done: true });
    expect(after.risks.find((r) => r.kind === "competitor")).toMatchObject({ dismissed: true });
    await send("PUT", `/v1/deals/${id}/decisions`, { ...step, done: false });
    expect((await deal(id)).steps[0]).toMatchObject({ done: false });
    expect((await send("PUT", `/v1/deals/${id}/decisions`, { ...step, quote: "something else entirely", done: true })).statusCode).toBe(
      409,
    );
  });

  it("adds call notes once per idempotency key, briefs them, and deletes them", async () => {
    addDeal();
    await connect("hubspot");
    await sync();
    const id = (await list()).deals[0]!.id;
    const note = { title: "Call with the CFO", body: "Robert liked it.\nNext step: send the one-depot price by 22 December" };
    const headers = { "idempotency-key": `note-${id}-aaaa` };
    const first = await send("POST", `/v1/deals/${id}/notes`, note, key, headers);
    const again = await send("POST", `/v1/deals/${id}/notes`, note, key, headers);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    await write();
    const d = await deal(id);
    expect(d.timeline).toHaveLength(1);
    expect(d.steps).toEqual([expect.objectContaining({ text: "send the one-depot price by 22 December", owner: "us" })]);
    const { id: noteId } = first.json() as { id: number };
    expect((await send("DELETE", `/v1/deals/${id}/notes/${noteId}`)).statusCode).toBe(204);
    expect((await send("DELETE", `/v1/deals/${id}/notes/${noteId}`)).statusCode).toBe(404);
    await write();
    expect((await deal(id)).steps).toEqual([]);
  });

  it("deletes a mailbox's mail with the mailbox, and gets a shared mail back from a colleague's", async () => {
    addDeal();
    fake.addMail(mail({ boxes: [MAYA, JON], cc: JON }), mail({ text: "Only to Maya." }));
    await connect("hubspot", "maya", "jon");
    await sync();
    await sync();
    expect(await count("messages")).toBe(2);
    const { connections: all } = (await get("/v1/connections")).json() as {
      connections: { id: number; account: string; status: string }[];
    };
    expect(all.map((c) => c.account)).toEqual(["4471902", MAYA, JON]);
    expect((await send("DELETE", `/v1/connections/${all[1]!.id}`)).statusCode).toBe(204);
    await sync();
    expect(await count("messages")).toBe(1);
    expect((await send("DELETE", `/v1/connections/${all[0]!.id}`)).statusCode).toBe(204);
    expect(await count("deals")).toBe(0);
  });

  describe("failures", () => {
    const status = async () =>
      ((await get("/v1/connections")).json() as { connections: { status: string; error: string | null }[] }).connections[0]!;
    const due = () => pool.query("UPDATE connections SET sync_after = now() WHERE status <> 'reconnect'");

    it("refuses a bad credential when it is added, and says when the service is down", async () => {
      expect((await send("PUT", "/v1/connections/gmail", { refreshToken: "revoked-token" })).statusCode).toBe(400);
      expect((await send("PUT", "/v1/connections/hubspot", { token: "wrong-token-1" })).statusCode).toBe(400);
      fake.failing.set("/token", 503);
      expect((await send("PUT", "/v1/connections/gmail", { refreshToken: TOKENS.maya })).statusCode).toBe(502);
      expect((await get("/v1/connections")).json()).toEqual({ connections: [] });
    }, 15_000);
    it("says Gmail is not configured without a Google client", async () => {
      const { GOOGLE_CLIENT_ID: _, ...rest } = config;
      const bare = buildApp({ config: rest, pool });
      const res = await inject(bare, {
        method: "PUT",
        url: "/v1/connections/gmail",
        headers: auth(key),
        payload: { refreshToken: TOKENS.maya },
      });
      expect(res.statusCode).toBe(503);
    });
    it("retries an outage and recovers", async () => {
      addDeal();
      await connect("hubspot");
      fake.failing.set("/crm/objects", 500);
      await sync();
      expect(fake.calls.filter((c) => c.endsWith("/search"))).toHaveLength(3);
      expect(await status()).toMatchObject({ status: "retrying", error: "HubSpot returned 500" });
      fake.failing.clear();
      await due();
      await sync();
      expect(await status()).toMatchObject({ status: "ok", error: null });
    });
    it("stops when access is revoked, until a new credential is saved", async () => {
      await connect("maya");
      fake.mailboxes.delete(TOKENS.maya);
      await sync();
      expect(await status()).toMatchObject({ status: "reconnect" });
      await due();
      fake.calls.length = 0;
      await sync();
      expect(fake.calls).toEqual([]);
      fake.mailboxes.set(TOKENS.maya, MAYA);
      await connect("maya");
      await sync();
      expect(await status()).toMatchObject({ status: "ok" });
    });
    it("gives interrupted work back at shutdown", async () => {
      addDeal();
      await connect("hubspot");
      await sync(AbortSignal.abort());
      const { rows } = await pool.query("SELECT attempts, sync_after <= now() AS due, status FROM connections WHERE status = 'ok'");
      expect(rows).toEqual([{ attempts: 0, due: true, status: "ok" }]);
      await sync();
      await write({ enabled: true, brief: () => Promise.reject(new Error("aborted")) }, AbortSignal.abort());
      expect((await list()).deals[0]).toMatchObject({ updating: false, brief: { by: "rules" } }); // no sources: no model call
    });
    it("two workers never claim the same job", async () => {
      addDeal();
      addDeal({ id: "9002", name: "Second" });
      await connect("hubspot");
      const claims = await Promise.all([connections().claim(5, 60_000), connections().claim(5, 60_000)]);
      expect(claims.flat()).toHaveLength(1);
      await due();
      await sync();
      const repo = new BriefRepository(pool);
      const jobs = (await Promise.all([repo.claim(5, 60_000), repo.claim(5, 60_000)])).flat();
      expect(new Set(jobs.map((j) => j.dealId)).size).toBe(2);
      expect(jobs).toHaveLength(2);
    });
  });

  describe("the API itself", () => {
    it("never shows or changes another team's data", async () => {
      addDeal();
      await connect("hubspot");
      await sync();
      const id = (await list()).deals[0]!.id;
      const conn = ((await get("/v1/connections")).json() as { connections: { id: number }[] }).connections[0]!.id;
      const decision = { item: "step", source: "m1", quote: "anything", done: true };
      expect((await list(otherKey)).total).toBe(0);
      const answers = await Promise.all([
        get(`/v1/deals/${id}`, otherKey),
        send("POST", `/v1/deals/${id}/notes`, { title: "a", body: "b" }, otherKey),
        send("POST", `/v1/deals/${id}/brief`, {}, otherKey),
        send("PUT", `/v1/deals/${id}/decisions`, decision, otherKey),
        send("DELETE", `/v1/deals/${id}/notes/1`, {}, otherKey),
        send("POST", `/v1/connections/${conn}/sync`, {}, otherKey),
        send("DELETE", `/v1/connections/${conn}`, {}, otherKey),
      ]);
      expect(answers.map((a) => a.statusCode)).toEqual(Array(7).fill(404));
    });
    it("needs a valid key everywhere", async () => {
      const urls = ["/v1/deals", "/v1/deals/1", "/v1/connections"];
      for (const url of urls) {
        expect((await inject(app, url)).statusCode).toBe(401);
        expect((await get(url, "dbk_wrong")).statusCode).toBe(401);
      }
    });
    it("rejects bad input", async () => {
      const bad = await Promise.all([
        get("/v1/deals?limit=1000"),
        get("/v1/deals/abc"),
        send("POST", "/v1/deals/1/notes", { title: "", body: "x" }),
        send("POST", "/v1/deals/1/notes", { title: "x", body: "x".repeat(100_001) }),
        send("PUT", "/v1/deals/1/decisions", { item: "deal", source: "m1", quote: "x", done: true }),
        send("PUT", "/v1/connections/gmail", {}),
      ]);
      expect(bad.map((r) => r.statusCode)).toEqual(Array(6).fill(400));
      expect((await send("POST", "/v1/deals/1/notes", { title: "x", body: "x".repeat(500_000) })).statusCode).toBe(413);
    });
    it("stores credentials encrypted and never returns them", async () => {
      await connect("maya", "hubspot");
      const { rows } = await pool.query<{ secret: string }>("SELECT secret FROM connections");
      for (const r of rows) expect(Object.values(TOKENS)).not.toContain(r.secret);
      expect((await get("/v1/connections")).body).not.toMatch(/refresh-maya|hubspot-token|secret/);
    });
    it("limits how often a key can save connections", async () => {
      const strict = buildApp({ config: { ...config, CONNECT_RATE_LIMIT_PER_MINUTE: 1 }, pool });
      const put = () =>
        inject(strict, { method: "PUT", url: "/v1/connections/hubspot", headers: auth(key), payload: { token: TOKENS.hubspot } });
      expect([(await put()).statusCode, (await put()).statusCode]).toEqual([200, 429]);
    });
    it("reports health, readiness and metrics, and hides the details of a database failure", async () => {
      expect((await inject(app, "/healthz")).statusCode).toBe(200);
      expect((await inject(app, "/readyz")).statusCode).toBe(200);
      expect((await inject(app, "/metrics")).body).toContain("http_request_duration_seconds");
      expect((await inject(buildApp({ config, pool, isShuttingDown: () => true }), "/readyz")).statusCode).toBe(503);
      const dead = new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x" });
      const broken = buildApp({ config, pool: dead });
      expect((await inject(broken, "/readyz")).statusCode).toBe(503);
      const res = await inject(broken, { url: "/v1/deals", headers: auth(key) });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
      await dead.end();
    });
  });
});
