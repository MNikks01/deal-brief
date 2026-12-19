import { z } from "zod";
import { read, type FetchOptions } from "./fetch.js";
import { cleanEmail, type Person } from "./mail.js";

const V = "2026-09";
const Text = z.string().nullish();
const Paging = z.object({ next: z.object({ after: z.string() }).optional() }).optional();
const DealProperties = z.object({
  dealname: Text,
  amount: Text,
  deal_currency_code: Text,
  dealstage: Text,
  closedate: Text,
  createdate: Text,
  hubspot_owner_id: Text,
  hs_is_closed: Text,
  hs_lastmodifieddate: Text,
  hs_v2_date_entered_current_stage: Text,
});
const Deals = z.object({ results: z.array(z.object({ id: z.string(), properties: DealProperties })), paging: Paging });
const Account = z.object({ portalId: z.number() });
const Pipelines = z.object({ results: z.array(z.object({ stages: z.array(z.object({ id: z.string(), label: z.string() })) })) });
const Owners = z.object({ results: z.array(z.object({ id: z.string(), email: Text, firstName: Text, lastName: Text })), paging: Paging });
const Id = z.union([z.string(), z.number()]);
const Links = z.object({ results: z.array(z.object({ from: z.object({ id: Id }), to: z.array(z.object({ toObjectId: Id })) })) });
const Contacts = z.object({
  results: z.array(z.object({ id: z.string(), properties: z.object({ email: Text, firstname: Text, lastname: Text }) })),
});

export interface CrmDeal {
  crmId: string;
  name: string;
  amount: string | null;
  currency: string | null;
  stage: string;
  stageSince: Date | null;
  rep: string | null;
  closeDate: string | null;
  createdAt: Date;
  closed: boolean;
  modifiedAt: Date;
  contacts: Person[];
}
const date = (s: string | null | undefined) => {
  const d = new Date(s ?? "");
  return Number.isNaN(+d) ? null : d;
};
const fullName = (a: string | null | undefined, b: string | null | undefined) => [a, b].filter(Boolean).join(" ") || null;
/** HubSpot's search stops at 10,000 results. */
export const MAX_RESULTS = 10_000;
const PAGE = 200;

/** Reads deals and their contacts with a private app token (scopes: deals, contacts and owners, read only). */
export class HubSpot {
  constructor(
    private readonly token: string,
    private readonly o: FetchOptions & { baseUrl: string },
  ) {}

  private call<T>(path: string, schema: z.ZodType<T>, json?: unknown): Promise<T> {
    return read("HubSpot", `${this.o.baseUrl}${path}`, schema, this.o, { token: this.token, ...(json === undefined ? {} : { json }) });
  }

  private pipelines() {
    return this.call(`/crm/pipelines/${V}/deals`, Pipelines);
  }
  /** The account the token belongs to. Reads the pipelines too, so a token without access to deals is refused at once. */
  async account(): Promise<string> {
    await this.pipelines();
    return String((await this.call(`/account-info/${V}/details`, Account)).portalId);
  }

  private async owners(): Promise<Map<string, string>> {
    const owners = new Map<string, string>();
    let after: string | undefined;
    do {
      const page = await this.call(`/crm/owners/${V}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, Owners);
      for (const o of page.results) owners.set(o.id, fullName(o.firstName, o.lastName) ?? o.email ?? o.id);
      after = page.paging?.next?.after;
    } while (after);
    return owners;
  }

  /** Deals modified since a time, oldest change first, a page at a time. With no time: every open deal. */
  async *deals(since: Date | null): AsyncGenerator<CrmDeal[]> {
    const stages = new Map((await this.pipelines()).results.flatMap((p) => p.stages.map((s) => [s.id, s.label] as const)));
    const owners = await this.owners();
    const filter = since
      ? { propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(+since) }
      : { propertyName: "hs_is_closed", operator: "EQ", value: "false" };
    let after: string | undefined;
    for (let seen = 0; seen < MAX_RESULTS; seen += PAGE) {
      const res = await this.call(`/crm/objects/${V}/deals/search`, Deals, {
        filterGroups: [{ filters: [filter] }],
        sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }],
        properties: Object.keys(DealProperties.shape),
        limit: PAGE,
        ...(after ? { after } : {}),
      });
      const contacts = await this.contacts(res.results.map((d) => d.id));
      yield res.results.flatMap(({ id, properties: p }): CrmDeal[] => {
        const modifiedAt = date(p.hs_lastmodifieddate);
        if (!modifiedAt) return [];
        return [
          {
            crmId: id,
            name: p.dealname?.slice(0, 300) || `Deal ${id}`,
            amount: p.amount && /^\d{1,13}(\.\d+)?$/.test(p.amount) ? p.amount : null,
            currency: p.deal_currency_code && /^[A-Z]{3}$/.test(p.deal_currency_code) ? p.deal_currency_code : null,
            stage: stages.get(p.dealstage ?? "") ?? p.dealstage ?? "Unknown",
            stageSince: date(p.hs_v2_date_entered_current_stage),
            rep: owners.get(p.hubspot_owner_id ?? "") ?? null,
            closeDate: date(p.closedate)?.toISOString().slice(0, 10) ?? null,
            createdAt: date(p.createdate) ?? modifiedAt,
            closed: p.hs_is_closed === "true",
            modifiedAt,
            contacts: contacts.get(id) ?? [],
          },
        ];
      });
      after = res.paging?.next?.after;
      if (!after) return;
    }
  }

  private async contacts(dealIds: string[]): Promise<Map<string, Person[]>> {
    if (!dealIds.length) return new Map();
    const links = await this.call(`/crm/associations/${V}/deals/contacts/batch/read`, Links, { inputs: dealIds.map((id) => ({ id })) });
    const ids = [...new Set(links.results.flatMap((l) => l.to.map((t) => String(t.toObjectId))))];
    const people = new Map<string, Person>();
    for (let i = 0; i < ids.length; i += 100) {
      const res = await this.call(`/crm/objects/${V}/contacts/batch/read`, Contacts, {
        properties: ["email", "firstname", "lastname"],
        inputs: ids.slice(i, i + 100).map((id) => ({ id })),
      });
      for (const c of res.results) {
        const email = cleanEmail(c.properties.email ?? "");
        if (email) people.set(c.id, { email, name: fullName(c.properties.firstname, c.properties.lastname) });
      }
    }
    return new Map(links.results.map((l) => [String(l.from.id), l.to.flatMap((t) => people.get(String(t.toObjectId)) ?? [])]));
  }
}
