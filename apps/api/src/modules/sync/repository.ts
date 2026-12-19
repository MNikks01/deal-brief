import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import type { CrmDeal } from "./hubspot.js";
import type { Mail } from "./mail.js";

/** Writes what Gmail and HubSpot sent. Everything here can run twice with the same input and change nothing. */
export class SyncRepository {
  constructor(
    private readonly pool: pg.Pool,
    /** Mail arrives in bursts, so a brief waits for a short quiet spell. */
    private readonly briefDelayMs: number,
  ) {}

  /** Returns true if the deal has a contact it did not have before. */
  async upsertDeal(owner: number, connectionId: number, d: CrmDeal): Promise<boolean> {
    return transaction(this.pool, async (db) => {
      const old = await db.query<{ stage: string; amount: string | null; close_date: string | null; closed: boolean; name: string }>(
        "SELECT stage, amount::text, close_date::text, closed, name FROM deals WHERE connection_id = $1 AND crm_id = $2 FOR UPDATE",
        [connectionId, d.crmId],
      );
      const was = old.rows[0];
      if (!was && d.closed) return false;
      const { rows } = await db.query<{ id: string; amount: string | null }>(
        `INSERT INTO deals (api_key_id, connection_id, crm_id, name, amount, currency, stage, stage_since, rep, close_date, crm_created_at, closed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (connection_id, crm_id) DO UPDATE SET name = EXCLUDED.name, amount = EXCLUDED.amount, currency = EXCLUDED.currency,
           stage_since = COALESCE(EXCLUDED.stage_since, CASE WHEN deals.stage = EXCLUDED.stage THEN deals.stage_since ELSE now() END),
           stage = EXCLUDED.stage, rep = EXCLUDED.rep, close_date = EXCLUDED.close_date, closed = EXCLUDED.closed
         RETURNING id, amount::text`,
        [owner, connectionId, d.crmId, d.name, d.amount, d.currency, d.stage, d.stageSince, d.rep, d.closeDate, d.createdAt, d.closed],
      );
      const { id, amount } = rows[0]!;
      const fields = [
        ["stage", was?.stage, d.stage],
        ["amount", was?.amount, amount],
        ["close_date", was?.close_date, d.closeDate],
      ] as const;
      const changes = was ? fields.filter(([, a, b]) => a !== b) : [];
      for (const [field, a, b] of changes)
        await db.query("INSERT INTO deal_changes (deal_id, field, old, new) VALUES ($1, $2, $3, $4)", [id, field, a, b]);

      const emails = d.contacts.map((c) => c.email);
      const removed = await db.query("DELETE FROM deal_contacts WHERE deal_id = $1 AND NOT (email = ANY($2))", [id, emails]);
      const saved = await db.query<{ fresh: boolean }>(
        `INSERT INTO deal_contacts (deal_id, email, name)
         SELECT DISTINCT ON (c.email) $1::bigint, c.email, c.name FROM unnest($2::text[], $3::text[]) AS c(email, name)
         ON CONFLICT (deal_id, email) DO UPDATE SET name = EXCLUDED.name RETURNING xmax = 0 AS fresh`,
        [id, emails, d.contacts.map((c) => c.name)],
      );
      const newContact = saved.rows.some((r) => r.fresh);
      if (d.closed) await db.query("UPDATE deals SET brief_after = NULL WHERE id = $1", [id]);
      else if (!was || was.closed || was.name !== d.name || changes.length || removed.rowCount || newContact)
        await this.requestBriefs(db, [id]);
      return newContact && !d.closed;
    });
  }

  private requestBriefs(db: pg.PoolClient, dealIds: string[]) {
    return db.query(
      `UPDATE deals SET brief_after = now() + make_interval(secs => $2::float8 / 1000), brief_attempts = 0, brief_run = brief_run + 1
       WHERE id = ANY($1)`,
      [dealIds, this.briefDelayMs],
    );
  }

  /** New contacts have past mail to read. A mailbox being synced right now picks them up on its next turn. */
  async wakeMailboxes(owner: number): Promise<void> {
    await this.pool.query(
      `UPDATE connections SET sync_after = LEAST(sync_after, now())
       WHERE api_key_id = $1 AND kind = 'gmail' AND status = 'ok' AND attempts = 0`,
      [owner],
    );
  }

  /** Every contact on the team's open deals. */
  async contacts(owner: number): Promise<string[]> {
    const { rows } = await this.pool.query<{ email: string }>(
      "SELECT DISTINCT c.email FROM deal_contacts c JOIN deals d ON d.id = c.deal_id WHERE d.api_key_id = $1 AND NOT d.closed ORDER BY 1",
      [owner],
    );
    return rows.map((r) => r.email);
  }

  async backfilled(connectionId: number): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ email: string }>("SELECT email FROM gmail_backfills WHERE connection_id = $1", [connectionId]);
    return new Set(rows.map((r) => r.email));
  }
  async markBackfilled(connectionId: number, emails: string[]): Promise<void> {
    await this.pool.query("INSERT INTO gmail_backfills (connection_id, email) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING", [
      connectionId,
      emails,
    ]);
  }
  async forgetBackfills(connectionId: number): Promise<void> {
    await this.pool.query("DELETE FROM gmail_backfills WHERE connection_id = $1", [connectionId]);
  }

  /** Stores a message once per team and asks for new briefs on the open deals it belongs to. False if it was there already. */
  async saveMail(owner: number, connectionId: number, m: Mail, fromUs: boolean): Promise<boolean> {
    return transaction(this.pool, async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO messages (api_key_id, connection_id, message_key, from_email, from_name, from_us, subject, body, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (api_key_id, message_key) DO NOTHING RETURNING id`,
        [owner, connectionId, m.key, m.from.email, m.from.name, fromUs, m.subject, m.body, m.sentAt],
      );
      const id = rows[0]?.id;
      if (!id) return false;
      await db.query("INSERT INTO message_people (message_id, email) SELECT $1, unnest($2::text[])", [id, m.people]);
      const deals = await db.query<{ id: string }>(
        `SELECT d.id FROM deals d WHERE d.api_key_id = $1 AND NOT d.closed
           AND d.id IN (SELECT deal_id FROM deal_contacts WHERE email = ANY($2)) ORDER BY d.id FOR UPDATE`,
        [owner, m.people],
      );
      await this.requestBriefs(
        db,
        deals.rows.map((d) => d.id),
      );
      return true;
    });
  }
}
