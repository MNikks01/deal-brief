import { z } from "zod";

const Env = z.object({
  API_URL: z.string().url().default("http://localhost:3000"),
  /** The team's API key. Read only on the server: pages and server actions call the API, the browser never does. */
  WEB_API_KEY: z.string().min(1).optional(),
});
const env = () => Env.parse({ API_URL: process.env.API_URL || undefined, WEB_API_KEY: process.env.WEB_API_KEY || undefined });

export const Id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const Severity = z.enum(["high", "medium"]);
const StepSchema = z.object({
  text: z.string(),
  owner: z.enum(["us", "buyer"]),
  due: z.string().nullable(),
  source: z.string(),
  quote: z.string(),
  done: z.boolean(),
  overdue: z.boolean(),
});
export type Step = z.infer<typeof StepSchema>;
const RiskSchema = z.object({
  kind: z.string(),
  severity: Severity,
  text: z.string(),
  source: z.string().nullable(),
  quote: z.string().nullable(),
  dismissed: z.boolean(),
});
export type Risk = z.infer<typeof RiskSchema>;

const DealSummarySchema = z.object({
  id: z.number(),
  name: z.string(),
  amount: z.string().nullable(),
  currency: z.string().nullable(),
  stage: z.string(),
  rep: z.string().nullable(),
  closeDate: z.string().nullable(),
  lastInAt: z.string().nullable(),
  lastOutAt: z.string().nullable(),
  updating: z.boolean(),
  brief: z.object({ by: z.enum(["claude", "rules"]), at: z.string(), dropped: z.number(), read: z.number(), total: z.number() }).nullable(),
  summary: z.array(z.object({ text: z.string(), source: z.string(), quote: z.string() })),
  steps: z.array(StepSchema),
  risks: z.array(RiskSchema),
});
export type DealSummary = z.infer<typeof DealSummarySchema>;
export const DealListSchema = z.object({ deals: z.array(DealSummarySchema), total: z.number() });
const TimelineSchema = z.object({
  ref: z.string(),
  side: z.enum(["us", "buyer", "call"]),
  who: z.string(),
  at: z.string(),
  title: z.string(),
  text: z.string(),
});
export type TimelineItem = z.infer<typeof TimelineSchema>;
export const DealSchema = DealSummarySchema.extend({
  contacts: z.array(z.object({ email: z.string(), name: z.string().nullable(), wrote: z.boolean() })),
  timeline: z.array(TimelineSchema),
});
export const ConnectionListSchema = z.object({
  connections: z.array(
    z.object({
      id: z.number(),
      kind: z.enum(["gmail", "hubspot"]),
      account: z.string(),
      status: z.enum(["ok", "retrying", "reconnect"]),
      error: z.string().nullable(),
      lastSyncedAt: z.string().nullable(),
    }),
  ),
});

const ErrorBody = z.object({
  error: z.string(),
  issues: z.object({ formErrors: z.array(z.string()), fieldErrors: z.record(z.string(), z.array(z.string())) }).optional(),
});

export class NotConfigured extends Error {}
export const configured = () => Boolean(env().WEB_API_KEY);

async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  const { API_URL, WEB_API_KEY } = env();
  if (!WEB_API_KEY) throw new NotConfigured("WEB_API_KEY is not set");
  return fetchImpl(new URL(path, API_URL), {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${WEB_API_KEY}`, "content-type": "application/json", ...init.headers },
  });
}

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await call(path, {}, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}

export async function apiPost(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  return send("POST", path, body, fetchImpl);
}

export function apiPut(path: string, body: unknown, fetchImpl: typeof fetch = fetch) {
  return send("PUT", path, body, fetchImpl);
}

export function apiDelete(path: string, fetchImpl: typeof fetch = fetch) {
  return send("DELETE", path, undefined, fetchImpl);
}

/** A write for server actions. A 4xx comes back as its message so the form can show it; 5xx throws. */
async function send(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const res = await call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, fetchImpl);
  if (res.ok) return { ok: true, data: res.status === 204 ? null : await res.json() };
  if (res.status >= 500) throw new Error(`API ${res.status} for ${path}`);
  const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
  if (!parsed.success) return { ok: false, error: `Request failed (${res.status})` };
  // A validation 400 names the fields at fault, e.g. "mobile: Invalid".
  const { error, issues } = parsed.data;
  const details = [...(issues?.formErrors ?? []), ...Object.entries(issues?.fieldErrors ?? {}).map(([f, ms]) => `${f}: ${ms.join(", ")}`)];
  return { ok: false, error: details.length ? details.join("; ") : error };
}
