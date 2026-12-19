import type pg from "pg";
import type { Brief, Source } from "./brief.js";

export interface BriefJob {
  dealId: number;
  run: number;
  attempts: number;
  name: string;
  stage: string;
  amount: string | null;
  closeDate: string | null;
}
export interface Material {
  sources: Source[];
  total: number;
  changes: string[];
  lastInAt: Date | null;
  lastOutAt: Date | null;
  buyers: number;
}

/** A deal's mail: anything with one of its contacts on it, from a month before the deal was opened. */
export const DEAL_MESSAGES = `SELECT m.* FROM messages m JOIN deals d ON d.id = $1 AND d.api_key_id = m.api_key_id
  WHERE m.sent_at >= d.crm_created_at - interval '30 days'
    AND m.id IN (SELECT p.message_id FROM message_people p JOIN deal_contacts c ON c.email = p.email WHERE c.deal_id = $1)`;
const MAX_MESSAGES = 60;
const MAX_NOTES = 10;

interface MessageRow {
  id: string;
  from_us: boolean;
  from_email: string;
  from_name: string | null;
  subject: string;
  body: string;
  sent_at: Date;
}

export class BriefRepository {
  constructor(private readonly pool: pg.Pool) {}

  async claim(limit: number, leaseMs: number): Promise<BriefJob[]> {
    const { rows } = await this.pool.query<{
      id: string;
      brief_run: number;
      brief_attempts: number;
      name: string;
      stage: string;
      amount: string | null;
      close_date: string | null;
    }>(
      `WITH due AS (
         SELECT id FROM deals WHERE brief_after <= now() ORDER BY brief_after LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE deals d SET brief_after = now() + make_interval(secs => $2::float8 / 1000), brief_run = d.brief_run + 1,
              brief_attempts = d.brief_attempts + 1
       FROM due WHERE d.id = due.id
       RETURNING d.id, d.brief_run, d.brief_attempts, d.name, d.stage, d.amount::text || COALESCE(' ' || d.currency, '') AS amount,
                 d.close_date::text`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      dealId: Number(r.id),
      run: r.brief_run,
      attempts: r.brief_attempts,
      name: r.name,
      stage: r.stage,
      amount: r.amount,
      closeDate: r.close_date,
    }));
  }

  async material(dealId: number): Promise<Material> {
    const [messages, notes, facts, changes] = await Promise.all([
      this.pool.query<MessageRow>(`${DEAL_MESSAGES} ORDER BY m.sent_at DESC LIMIT ${MAX_MESSAGES}`, [dealId]),
      this.pool.query<{ id: string; title: string; body: string; occurred_at: Date }>(
        `SELECT id, title, body, occurred_at FROM notes WHERE deal_id = $1 ORDER BY occurred_at DESC LIMIT ${MAX_NOTES}`,
        [dealId],
      ),
      this.pool.query<{ last_in: Date | null; last_out: Date | null; buyers: number; total: number }>(
        `SELECT max(sent_at) FILTER (WHERE NOT from_us) AS last_in, max(sent_at) FILTER (WHERE from_us) AS last_out,
                count(DISTINCT from_email) FILTER (WHERE NOT from_us)::int AS buyers,
                (count(*) + (SELECT count(*) FROM notes WHERE deal_id = $1))::int AS total FROM (${DEAL_MESSAGES}) m`,
        [dealId],
      ),
      this.pool.query<{ field: string; old: string | null; new: string | null; at: Date }>(
        "SELECT field, old, new, at FROM deal_changes WHERE deal_id = $1 ORDER BY id DESC LIMIT 10",
        [dealId],
      ),
    ]);
    const f = facts.rows[0]!;
    return {
      sources: [
        ...messages.rows.map((m): Source => ({
          ref: `m${m.id}`,
          side: m.from_us ? "us" : "buyer",
          who: m.from_name ?? m.from_email.split("@")[0]!,
          at: m.sent_at,
          title: m.subject,
          text: m.body,
        })),
        ...notes.rows.map((n): Source => ({ ref: `n${n.id}`, side: "call", who: "Call", at: n.occurred_at, title: n.title, text: n.body })),
      ],
      total: f.total,
      changes: changes.rows
        .reverse()
        .map((c) => `${c.field} ${c.old ?? "none"} to ${c.new ?? "none"} on ${c.at.toISOString().slice(0, 10)}`),
      lastInAt: f.last_in,
      lastOutAt: f.last_out,
      buyers: f.buyers,
    };
  }

  /** False if the deal changed while the brief was being written; a new one is already due. */
  async save(job: BriefJob, m: Material, brief: Brief, by: "claude" | "rules", dropped: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `WITH current AS (
         UPDATE deals SET last_in_at = $3, last_out_at = $4, buyers = $5, brief_after = NULL, brief_attempts = 0
         WHERE id = $1 AND brief_run = $2 RETURNING id
       )
       INSERT INTO briefs (deal_id, body, made_by, dropped) SELECT id, $6, $7, $8 FROM current
       ON CONFLICT (deal_id) DO UPDATE
         SET body = EXCLUDED.body, made_by = EXCLUDED.made_by, dropped = EXCLUDED.dropped, created_at = now()`,
      [job.dealId, job.run, m.lastInAt, m.lastOutAt, m.buyers, JSON.stringify(brief), by, dropped],
    );
    return rowCount === 1;
  }

  async retry(job: BriefJob, inMs: number): Promise<void> {
    await this.pool.query(
      "UPDATE deals SET brief_after = now() + make_interval(secs => $3::float8 / 1000) WHERE id = $1 AND brief_run = $2",
      [job.dealId, job.run, inMs],
    );
  }

  async backlog(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM deals WHERE brief_after <= now()");
    return rows[0]!.n;
  }
}
