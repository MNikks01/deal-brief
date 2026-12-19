import express, { type Express } from "express";
import { z } from "zod";

// Dev, CI and tests only: the parts of Google's and HubSpot's APIs that this product reads, over data held in memory.

export interface FakeMail {
  /** Mailboxes that hold a copy. */
  boxes: string[];
  from: string;
  to: string;
  cc?: string;
  subject: string;
  text?: string;
  html?: string;
  at: Date;
  headers?: Record<string, string>;
  labels?: string[];
}
export interface FakeDeal {
  id: string;
  name: string;
  amount: string | null;
  stage: string;
  stageSince: Date;
  owner: string;
  closeDate: Date;
  createdAt: Date;
  closed?: boolean;
  contacts: string[];
  modifiedAt: Date;
}
export interface FakeContact {
  email: string;
  first: string;
  last: string;
}

const ids = z.object({ inputs: z.array(z.object({ id: z.string() })) });
const Search = z.object({
  filterGroups: z.array(z.object({ filters: z.array(z.object({ propertyName: z.string(), operator: z.string(), value: z.string() })) })),
  limit: z.number(),
  after: z.string().optional(),
});

export class FakeSources {
  /** Refresh token to mailbox. */
  readonly mailboxes = new Map<string, string>();
  readonly hubspotTokens = new Set<string>();
  readonly deals = new Map<string, FakeDeal>();
  readonly contacts = new Map<string, FakeContact>();
  readonly stages = new Map<string, string>();
  readonly owners = new Map<string, string>();
  /** Paths asked for, oldest first. */
  readonly calls: string[] = [];
  /** Answer this path prefix with this status until removed. */
  readonly failing = new Map<string, number>();
  /** History before this id has expired. */
  oldestHistory = 0;
  private readonly mail: (FakeMail & { id: string; historyId: number })[] = [];
  nextId = 1000;

  addMail(...mails: FakeMail[]): void {
    for (const m of mails) {
      const n = this.nextId++;
      this.mail.push({ ...m, id: `msg${n}`, historyId: n });
    }
  }

  /** Tests: a clean slate, keeping accounts, stages, owners and contacts. */
  reset(): void {
    this.deals.clear();
    this.failing.clear();
    this.mail.length = 0;
    this.calls.length = 0;
    this.oldestHistory = 0;
  }

  private message(m: FakeMail & { id: string }, full: boolean) {
    const data = (s: string) => ({ data: Buffer.from(s).toString("base64url") });
    const headers = {
      From: m.from,
      To: m.to,
      ...(m.cc ? { Cc: m.cc } : {}),
      Subject: m.subject,
      "Message-ID": `<${m.id}@mail.example>`,
      ...m.headers,
    };
    return {
      id: m.id,
      labelIds: m.labels ?? ["INBOX"],
      internalDate: String(+m.at),
      payload: {
        mimeType: "multipart/alternative",
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
        ...(full
          ? {
              parts: [
                ...(m.text === undefined ? [] : [{ mimeType: "text/plain", filename: "", body: data(m.text) }]),
                ...(m.html === undefined ? [] : [{ mimeType: "text/html", filename: "", body: data(m.html) }]),
              ],
            }
          : {}),
      },
    };
  }

  app(): Express {
    const app = express();
    app.use(express.json({ limit: "1mb" }), express.urlencoded({ extended: false }));
    app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
    app.use((req, res, next) => {
      this.calls.push(req.path);
      const status = [...this.failing].find(([prefix]) => req.path.startsWith(prefix))?.[1];
      if (status) return void res.status(status).json({ error: "failing on purpose" });
      next();
    });
    const token = (header: string | undefined) => header?.replace("Bearer ", "") ?? "";

    app.post("/token", (req, res) => {
      const { refresh_token } = z.object({ refresh_token: z.string() }).parse(req.body);
      if (!this.mailboxes.has(refresh_token)) return void res.status(400).json({ error: "invalid_grant" });
      res.json({ access_token: `access-${refresh_token}`, expires_in: 3599, token_type: "Bearer" });
    });

    const gmail = express.Router();
    gmail.use((req, res, next) => {
      const box = this.mailboxes.get(token(req.headers.authorization).replace("access-", ""));
      if (!box) return void res.status(401).json({ error: { code: 401 } });
      res.locals.box = box;
      next();
    });
    const inBox = (box: unknown) => this.mail.filter((m) => m.boxes.includes(String(box)));
    const latest = () => String(this.nextId - 1);
    gmail.get("/profile", (_req, res) => void res.json({ emailAddress: String(res.locals.box), historyId: latest() }));
    gmail.get("/history", (req, res) => {
      const since = Number(req.query.startHistoryId);
      if (since < this.oldestHistory) return void res.status(404).json({ error: { code: 404 } });
      const added = inBox(res.locals.box).filter((m) => m.historyId > since);
      res.json({
        ...(added.length ? { history: added.map((m) => ({ id: String(m.historyId), messagesAdded: [{ message: { id: m.id } }] })) } : {}),
        historyId: latest(),
      });
    });
    gmail.get("/messages", (req, res) => {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const emails = [...q.matchAll(/(?:from|to|cc):(\S+?)(?=[\s}])/g)].map((m) => m[1]!);
      const after = Date.now() - Number(/newer_than:(\d+)d/.exec(q)?.[1] ?? 0) * 86_400_000;
      const hits = inBox(res.locals.box)
        .filter((m) => +m.at >= after && emails.some((e) => `${m.from} ${m.to} ${m.cc ?? ""}`.toLowerCase().includes(e)))
        .sort((a, b) => +b.at - +a.at);
      const from = Number(req.query.pageToken ?? 0);
      const to = from + Number(req.query.maxResults);
      const page = hits.slice(from, to).map((m) => ({ id: m.id, threadId: m.id }));
      res.json({ ...(page.length ? { messages: page } : {}), ...(to < hits.length ? { nextPageToken: String(to) } : {}) });
    });
    gmail.get("/messages/:id", (req, res) => {
      const m = inBox(res.locals.box).find((x) => x.id === req.params.id);
      if (!m) return void res.status(404).json({ error: { code: 404 } });
      res.json(this.message(m, req.query.format === "full"));
    });
    app.use("/gmail/v1/users/me", gmail);

    app.use(["/account-info", "/crm"], (req, res, next) =>
      this.hubspotTokens.has(token(req.headers.authorization)) ? next() : void res.status(401).json({}),
    );
    app.get("/account-info/2026-09/details", (_req, res) => void res.json({ portalId: 4471902 }));
    app.get(
      "/crm/pipelines/2026-09/deals",
      (_req, res) => void res.json({ results: [{ id: "default", stages: [...this.stages].map(([id, label]) => ({ id, label })) }] }),
    );
    app.get("/crm/owners/2026-09", (_req, res) => {
      const results = [...this.owners].map(([id, name]) => ({ id, firstName: name.split(" ")[0], lastName: name.split(" ")[1] }));
      res.json({ results });
    });
    app.post("/crm/objects/2026-09/deals/search", (req, res) => {
      const { filterGroups, limit, after } = Search.parse(req.body);
      const f = filterGroups[0]!.filters[0]!;
      const hits = [...this.deals.values()]
        .filter((d) => (f.propertyName === "hs_is_closed" ? !d.closed : +d.modifiedAt >= Number(f.value)))
        .sort((a, b) => +a.modifiedAt - +b.modifiedAt);
      const from = Number(after ?? 0);
      const results = hits.slice(from, from + limit).map((d) => ({
        id: d.id,
        properties: {
          dealname: d.name,
          amount: d.amount,
          deal_currency_code: "USD",
          dealstage: d.stage,
          closedate: d.closeDate.toISOString(),
          createdate: d.createdAt.toISOString(),
          hubspot_owner_id: d.owner,
          hs_is_closed: String(d.closed ?? false),
          hs_lastmodifieddate: d.modifiedAt.toISOString(),
          hs_v2_date_entered_current_stage: d.stageSince.toISOString(),
        },
      }));
      const next = from + limit < hits.length ? { paging: { next: { after: String(from + limit) } } } : {};
      res.json({ total: hits.length, results, ...next });
    });
    app.post("/crm/associations/2026-09/deals/contacts/batch/read", (req, res) => {
      const results = ids.parse(req.body).inputs.flatMap(({ id }) => {
        const contacts = this.deals.get(id)?.contacts ?? [];
        return contacts.length ? [{ from: { id }, to: contacts.map((c) => ({ toObjectId: Number(c), associationTypes: [] })) }] : [];
      });
      res.json({ status: "COMPLETE", results });
    });
    app.post("/crm/objects/2026-09/contacts/batch/read", (req, res) => {
      const results = ids.parse(req.body).inputs.flatMap(({ id }) => {
        const c = this.contacts.get(id);
        return c ? [{ id, properties: { email: c.email, firstname: c.first, lastname: c.last } }] : [];
      });
      res.json({ status: "COMPLETE", results });
    });
    return app;
  }
}
