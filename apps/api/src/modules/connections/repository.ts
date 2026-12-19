import type pg from "pg";
import type { SecretBox } from "../../lib/secrets.js";

export type Kind = "gmail" | "hubspot";
export interface Connection {
  id: number;
  kind: Kind;
  account: string;
  status: "ok" | "retrying" | "reconnect";
  error: string | null;
  lastSyncedAt: string | null;
}
export interface SyncJob {
  id: number;
  owner: number;
  kind: Kind;
  account: string;
  secret: string;
  cursor: string | null;
  attempts: number;
}
const context = (owner: number, kind: Kind, account: string) => `${owner}:${kind}:${account}`;

export class ConnectionRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly box: SecretBox,
  ) {}

  /** Adds a connection, or replaces the credential of one that exists, and syncs it straight away. */
  async save(owner: number, kind: Kind, account: string, secret: string): Promise<number> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO connections (api_key_id, kind, account, secret) VALUES ($1, $2, $3, $4)
       ON CONFLICT (api_key_id, kind, account) DO UPDATE
         SET secret = EXCLUDED.secret, status = 'ok', error = NULL, attempts = 0, sync_after = now()
       RETURNING id`,
      [owner, kind, account, this.box.encrypt(secret, context(owner, kind, account))],
    );
    return Number(rows[0]!.id);
  }

  async list(owner: number): Promise<Connection[]> {
    const { rows } = await this.pool.query<{
      id: string;
      kind: Kind;
      account: string;
      status: Connection["status"];
      error: string | null;
      last_synced_at: Date | null;
    }>("SELECT id, kind, account, status, error, last_synced_at FROM connections WHERE api_key_id = $1 ORDER BY id LIMIT 200", [owner]);
    return rows.map((r) => ({
      id: Number(r.id),
      kind: r.kind,
      account: r.account,
      status: r.status,
      error: r.error,
      lastSyncedAt: r.last_synced_at?.toISOString() ?? null,
    }));
  }

  /**
   * Removes a connection and everything read through it: a mailbox's messages, or HubSpot's deals with their notes and
   * briefs. A mail also held by a colleague's mailbox goes too, so the team's other mailboxes read past mail again.
   */
  async remove(owner: number, id: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `WITH gone AS (DELETE FROM connections WHERE id = $2 AND api_key_id = $1 RETURNING kind),
       reread AS (
         DELETE FROM gmail_backfills b USING connections c, gone
         WHERE gone.kind = 'gmail' AND c.id = b.connection_id AND c.api_key_id = $1 AND c.id <> $2
       ), rebrief AS (
         UPDATE deals SET brief_after = now(), brief_attempts = 0, brief_run = brief_run + 1 FROM gone
         WHERE gone.kind = 'gmail' AND api_key_id = $1 AND NOT closed
       )
       SELECT 1 FROM gone`,
      [owner, id],
    );
    return rowCount === 1;
  }

  async syncNow(owner: number, id: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      "UPDATE connections SET sync_after = LEAST(sync_after, now()) WHERE id = $2 AND api_key_id = $1 AND status <> 'reconnect'",
      [owner, id],
    );
    return rowCount === 1;
  }

  /** Claims due connections. Until it finishes, sync_after is when another worker may take over. */
  async claim(limit: number, leaseMs: number): Promise<SyncJob[]> {
    const { rows } = await this.pool.query<{
      id: string;
      api_key_id: string;
      kind: Kind;
      account: string;
      secret: string;
      cursor: string | null;
      attempts: number;
    }>(
      `WITH due AS (
         SELECT id FROM connections WHERE status <> 'reconnect' AND sync_after <= now() ORDER BY sync_after LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE connections c SET sync_after = now() + make_interval(secs => $2::float8 / 1000), attempts = c.attempts + 1
       FROM due WHERE c.id = due.id RETURNING c.id, c.api_key_id, c.kind, c.account, c.secret, c.cursor, c.attempts`,
      [limit, leaseMs],
    );
    return rows.map((r) => {
      const owner = Number(r.api_key_id);
      return {
        id: Number(r.id),
        owner,
        kind: r.kind,
        account: r.account,
        secret: this.box.decrypt(r.secret, context(owner, r.kind, r.account)),
        cursor: r.cursor,
        attempts: r.attempts,
      };
    });
  }

  async synced(id: number, cursor: string | null, nextInMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE connections SET status = 'ok', error = NULL, attempts = 0, cursor = $2, last_synced_at = now(),
              sync_after = now() + make_interval(secs => $3::float8 / 1000) WHERE id = $1`,
      [id, cursor, nextInMs],
    );
  }

  /** retryInMs null: the credential was refused, so wait for a new one. */
  async failed(id: number, error: string, retryInMs: number | null): Promise<void> {
    await this.pool.query(
      `UPDATE connections SET status = CASE WHEN $3::float8 IS NULL THEN 'reconnect' ELSE 'retrying' END, error = $2,
              sync_after = now() + make_interval(secs => COALESCE($3::float8, 0) / 1000) WHERE id = $1`,
      [id, error, retryInMs],
    );
  }

  /** Shutdown interrupted the sync: another worker can start it at once. */
  async release(id: number): Promise<void> {
    await this.pool.query("UPDATE connections SET sync_after = now(), attempts = attempts - 1 WHERE id = $1", [id]);
  }

  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM connections WHERE status <> 'reconnect' AND sync_after <= now()",
    );
    return rows[0]!.n;
  }
}
