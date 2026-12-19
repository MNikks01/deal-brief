import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import { Brief } from "../briefs/brief.js";
import { DEAL_MESSAGES } from "../briefs/repository.js";

export interface Decision {
  item: "step" | "risk";
  source: string;
  quote: string;
}
export interface DealRow {
  id: number;
  name: string;
  amount: string | null;
  currency: string | null;
  stage: string;
  stageSince: Date | null;
  rep: string | null;
  closeDate: string | null;
  createdAt: Date;
  lastInAt: Date | null;
  lastOutAt: Date | null;
  buyers: number;
  closePushes: number;
  writing: boolean;
  brief: { body: Brief; by: "claude" | "rules"; dropped: number; at: Date } | null;
  decisions: Decision[];
}
export interface TimelineItem {
  ref: string;
  side: "us" | "buyer" | "call";
  who: string;
  at: string;
  title: string;
  text: string;
}

interface Row {
  id: string;
  name: string;
  amount: string | null;
  currency: string | null;
  stage: string;
  stage_since: Date | null;
  rep: string | null;
  close_date: string | null;
  crm_created_at: Date;
  last_in_at: Date | null;
  last_out_at: Date | null;
  buyers: number;
  pushes: number;
  writing: boolean;
  body: unknown;
  made_by: "claude" | "rules" | null;
  dropped: number | null;
  briefed_at: Date | null;
  decisions: Decision[];
}
const SELECT = `SELECT d.id, d.name, d.amount::text, d.currency, d.stage, d.stage_since, d.rep, d.close_date::text, d.crm_created_at,
    d.last_in_at, d.last_out_at, d.buyers, d.brief_after IS NOT NULL AS writing, b.body, b.made_by, b.dropped, b.created_at AS briefed_at,
    (SELECT count(*)::int FROM deal_changes c WHERE c.deal_id = d.id AND c.field = 'close_date' AND c.new > c.old) AS pushes,
    (SELECT COALESCE(json_agg(json_build_object('item', x.item, 'source', x.source, 'quote', x.quote)), '[]')
     FROM decisions x WHERE x.deal_id = d.id) AS decisions
  FROM deals d LEFT JOIN briefs b ON b.deal_id = d.id`;
/** Asks for a new brief now, and makes one that is being written from older material unsaveable. */
const REBRIEF = "brief_after = now(), brief_attempts = 0, brief_run = brief_run + 1";

const toDeal = (r: Row): DealRow => ({
  id: Number(r.id),
  name: r.name,
  amount: r.amount,
  currency: r.currency,
  stage: r.stage,
  stageSince: r.stage_since,
  rep: r.rep,
  closeDate: r.close_date,
  createdAt: r.crm_created_at,
  lastInAt: r.last_in_at,
  lastOutAt: r.last_out_at,
  buyers: r.buyers,
  closePushes: r.pushes,
  writing: r.writing,
  brief: r.made_by && r.briefed_at ? { body: Brief.parse(r.body), by: r.made_by, dropped: r.dropped ?? 0, at: r.briefed_at } : null,
  decisions: r.decisions,
});

export class DealRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** Open deals, largest first. */
  async list(owner: number, page: PageQuery): Promise<{ deals: DealRow[]; total: number }> {
    const [rows, total] = await Promise.all([
      this.pool.query<Row>(
        `${SELECT} WHERE d.api_key_id = $1 AND NOT d.closed ORDER BY d.amount DESC NULLS LAST, d.id LIMIT $2 OFFSET $3`,
        [owner, page.limit, page.offset],
      ),
      this.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM deals WHERE api_key_id = $1 AND NOT closed", [owner]),
    ]);
    return { deals: rows.rows.map(toDeal), total: total.rows[0]!.n };
  }

  async find(owner: number, id: number): Promise<DealRow | undefined> {
    const { rows } = await this.pool.query<Row>(`${SELECT} WHERE d.api_key_id = $1 AND d.id = $2`, [owner, id]);
    return rows[0] && toDeal(rows[0]);
  }

  async contacts(dealId: number): Promise<{ email: string; name: string | null; wrote: boolean }[]> {
    const { rows } = await this.pool.query<{ email: string; name: string | null; wrote: boolean }>(
      `SELECT c.email, c.name, c.email IN (SELECT m.from_email FROM (${DEAL_MESSAGES}) m) AS wrote
       FROM deal_contacts c WHERE c.deal_id = $1 ORDER BY c.email LIMIT 50`,
      [dealId],
    );
    return rows;
  }

  /** The newest emails and call notes, newest first. */
  async timeline(dealId: number, limit: number): Promise<TimelineItem[]> {
    const { rows } = await this.pool.query<Omit<TimelineItem, "at"> & { at: Date }>(
      `(SELECT 'm' || m.id AS ref, CASE WHEN m.from_us THEN 'us' ELSE 'buyer' END AS side, COALESCE(m.from_name, m.from_email) AS who,
               m.sent_at AS at, m.subject AS title, m.body AS text FROM (${DEAL_MESSAGES}) m ORDER BY m.sent_at DESC LIMIT $2)
       UNION ALL
       (SELECT 'n' || id, 'call', 'Call', occurred_at, title, body FROM notes WHERE deal_id = $1 ORDER BY occurred_at DESC LIMIT $2)
       ORDER BY at DESC LIMIT $2`,
      [dealId, limit],
    );
    return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
  }

  /** False if the deal is not this team's, or is closed. */
  async rebrief(owner: number, id: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE deals SET ${REBRIEF} WHERE api_key_id = $1 AND id = $2 AND NOT closed`, [owner, id]);
    return rowCount === 1;
  }

  async addNote(dealId: number, n: { title: string; body: string; occurredAt: Date }): Promise<number> {
    const { rows } = await this.pool.query<{ id: string }>(
      `WITH due AS (UPDATE deals SET ${REBRIEF} WHERE id = $1 AND NOT closed)
       INSERT INTO notes (deal_id, title, body, occurred_at) VALUES ($1, $2, $3, $4) RETURNING id`,
      [dealId, n.title, n.body, n.occurredAt],
    );
    return Number(rows[0]!.id);
  }

  async removeNote(dealId: number, noteId: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `WITH gone AS (DELETE FROM notes WHERE id = $2 AND deal_id = $1 RETURNING deal_id),
       due AS (UPDATE deals SET ${REBRIEF} FROM gone WHERE deals.id = gone.deal_id AND NOT closed)
       SELECT 1 FROM gone`,
      [dealId, noteId],
    );
    return rowCount === 1;
  }

  async decide(dealId: number, d: Decision): Promise<void> {
    await this.pool.query("INSERT INTO decisions (deal_id, item, source, quote) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
      dealId,
      d.item,
      d.source,
      d.quote,
    ]);
  }
  async undecide(dealId: number, decisions: Decision[]): Promise<void> {
    await this.pool.query(
      `DELETE FROM decisions WHERE deal_id = $1
         AND (item, source, quote) IN (SELECT * FROM unnest($2::text[], $3::text[], $4::text[]))`,
      [dealId, decisions.map((d) => d.item), decisions.map((d) => d.source), decisions.map((d) => d.quote)],
    );
  }
}
