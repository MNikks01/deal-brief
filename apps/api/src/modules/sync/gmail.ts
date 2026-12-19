import { z } from "zod";
import { read, SourceError, type FetchOptions } from "./fetch.js";
import { GmailMessageSchema, type GmailMessage } from "./mail.js";

const Token = z.object({ access_token: z.string().min(1) });
const Profile = z.object({ emailAddress: z.string(), historyId: z.string() });
// Gmail leaves out empty lists.
const List = z.object({ messages: z.array(z.object({ id: z.string() })).optional(), nextPageToken: z.string().optional() });
const History = z.object({
  history: z.array(z.object({ messagesAdded: z.array(z.object({ message: z.object({ id: z.string() }) })).optional() })).optional(),
  nextPageToken: z.string().optional(),
  historyId: z.string(),
});

export interface GmailConfig extends FetchOptions {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  tokenUrl: string;
}

/** Read-only Gmail (scope gmail.readonly) for one mailbox. The access token lives for one sync. */
export class Gmail {
  private constructor(
    private readonly o: GmailConfig,
    private readonly token: string,
  ) {}

  static async open(refreshToken: string, o: GmailConfig): Promise<Gmail> {
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: o.clientId,
      client_secret: o.clientSecret,
    });
    return new Gmail(o, (await read("Google sign-in", o.tokenUrl, Token, o, { form })).access_token);
  }

  private get<T>(path: string, query: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
    const url = `${this.o.baseUrl}/gmail/v1/users/me/${path}?${new URLSearchParams(query).toString()}`;
    return read("Gmail", url, schema, this.o, { token: this.token });
  }

  profile() {
    return this.get("profile", {}, Profile);
  }

  /** Ids of mail with any of these people in the last `days` days, newest first, up to `max`. */
  async search(emails: string[], days: number, max: number): Promise<string[]> {
    const q = `newer_than:${days}d {${emails.flatMap((e) => [`from:${e}`, `to:${e}`, `cc:${e}`]).join(" ")}}`;
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.get("messages", { q, maxResults: "100", ...(pageToken ? { pageToken } : {}) }, List);
      ids.push(...(page.messages ?? []).map((m) => m.id));
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < max);
    return ids.slice(0, max);
  }

  /** Ids added since a history id. "expired" when Gmail no longer has it, and past mail must be read again. */
  async added(since: string): Promise<{ ids: string[]; historyId: string } | "expired"> {
    const ids = new Set<string>();
    let pageToken: string | undefined;
    let historyId = since;
    try {
      do {
        const query = { startHistoryId: since, historyTypes: "messageAdded", maxResults: "500", ...(pageToken ? { pageToken } : {}) };
        const page = await this.get("history", query, History);
        for (const h of page.history ?? []) for (const a of h.messagesAdded ?? []) ids.add(a.message.id);
        historyId = page.historyId;
        pageToken = page.nextPageToken;
      } while (pageToken);
    } catch (err) {
      if (err instanceof SourceError && err.kind === "gone") return "expired";
      throw err;
    }
    return { ids: [...ids], historyId };
  }

  /** metadata: who is on it, without its content. Undefined if it was deleted meanwhile. */
  async message(id: string, format: "metadata" | "full"): Promise<GmailMessage | undefined> {
    try {
      const m = await this.get(`messages/${encodeURIComponent(id)}`, { format }, GmailMessageSchema);
      return { ...m, labelIds: m.labelIds ?? [] };
    } catch (err) {
      if (err instanceof SourceError && err.kind === "gone") return undefined;
      throw err;
    }
  }
}
