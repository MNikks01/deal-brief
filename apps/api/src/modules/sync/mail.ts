import { z } from "zod";

export interface Person {
  email: string;
  name: string | null;
}
export interface Mail {
  key: string;
  from: Person;
  people: string[];
  subject: string;
  body: string;
  sentAt: Date;
}

const EMAIL = /^[a-z0-9._%+'-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
export const cleanEmail = (s: string): string | undefined => {
  const e = s.trim().toLowerCase();
  return EMAIL.test(e) ? e : undefined;
};
const domain = (email: string) => email.slice(email.indexOf("@") + 1);
const SHARED = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "proton.me"]);
/** Our side of a deal: the mailbox itself, or a colleague on the same company domain. */
export const isUs = (email: string, mailbox: string) =>
  email === mailbox || (domain(email) === domain(mailbox) && !SHARED.has(domain(mailbox)));

/** An address header: `"Rao, Priya" <priya@acme.com>, dev@acme.com`. Commas inside quotes do not split. */
export function parseAddresses(header: string): Person[] {
  return (header.match(/(?:"(?:[^"\\]|\\.)*"|[^,"])+/g) ?? []).flatMap((part) => {
    const angled = /<([^<>]+)>\s*$/.exec(part);
    const email = cleanEmail(angled ? angled[1]! : part);
    if (!email) return [];
    const name = angled ? part.slice(0, angled.index).trim().replace(/^"|"$/g, "").replace(/\\(.)/g, "$1").trim() : "";
    return [{ email, name: name || null }];
  });
}

interface Part {
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: { name: string; value: string }[] | undefined;
  body?: { data?: string | undefined } | undefined;
  parts?: Part[] | undefined;
}
const PartSchema: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    body: z.object({ data: z.string().optional() }).optional(),
    parts: z.array(PartSchema).optional(),
  }),
);
export interface GmailMessage {
  id: string;
  labelIds: string[];
  internalDate: string;
  payload: Part;
}
export const GmailMessageSchema = z.object({
  id: z.string(),
  labelIds: z.array(z.string()).optional(),
  internalDate: z.string().regex(/^\d+$/),
  payload: PartSchema,
});

const header = (p: Part, name: string) => p.headers?.find((h) => h.name.toLowerCase() === name)?.value.slice(0, 20_000) ?? "";

/** Everyone on a message, from its headers. */
export const peopleOf = (m: GmailMessage) => ["from", "to", "cc"].flatMap((h) => parseAddresses(header(m.payload, h)));

/** Drafts, spam and machine mail (out-of-office, bounces, lists) would look like someone answering. */
export function isNoise(m: GmailMessage): boolean {
  if (m.labelIds.some((l) => l === "DRAFT" || l === "SPAM" || l === "TRASH")) return true;
  const auto = header(m.payload, "auto-submitted").toLowerCase();
  return (auto !== "" && auto !== "no") || /^(bulk|junk|list|auto_reply)$/i.test(header(m.payload, "precedence").trim());
}

function findPart(p: Part, type: string): string | undefined {
  if (p.mimeType === type && p.body?.data && !p.filename) return Buffer.from(p.body.data, "base64url").toString("utf8");
  for (const child of p.parts ?? []) {
    const hit = findPart(child, type);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Every pattern here takes time in proportion to the text, however the HTML is broken. */
export const htmlToText = (html: string) =>
  html
    .replace(/<(style|script|head)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<blockquote\b[\s\S]*/i, "") // the quoted thread
    .replace(/<(br|\/p|\/div|\/li|\/tr)\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]+>/g, "")
    .replace(/&(?:#(\d{1,7})|(\w{2,6}));/g, (all, code: string | undefined, name: string | undefined) => {
      if (code) return Number(code) <= 0x10ffff ? String.fromCodePoint(Number(code)) : all;
      return ENTITIES[name!.toLowerCase()] ?? all;
    });

/** What the sender wrote in this message: no quoted thread, no signature. Otherwise every reply would repeat old promises. */
export function ownWords(text: string): string {
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\0", "").split("\n");
  const cut = lines.findIndex((l, i) => {
    const next = lines[i + 1] ?? "";
    return (
      /^\s*-{2,}\s*(original|forwarded) message/i.test(l) ||
      /^-- ?$/.test(l) ||
      // "On Tue, 9 Dec 2026 at 10:00, Priya <p@acme.com> wrote:" can wrap over two lines.
      /^\s*On\b.{6,200}\bwrote:\s*$/.test(/wrote:\s*$/.test(l) ? l : `${l} ${next}`) ||
      (/^\s*From:\s.+@/.test(l) && /^\s*(Sent|Date|To):/.test(next))
    );
  });
  return (cut === -1 ? lines : lines.slice(0, cut))
    .filter((l) => !/^\s*>/.test(l))
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const MAX_BODY = 20_000;
export function toMail(m: GmailMessage): Mail | undefined {
  const from = parseAddresses(header(m.payload, "from"))[0];
  if (!from) return undefined;
  const text = findPart(m.payload, "text/plain") ?? htmlToText(findPart(m.payload, "text/html") ?? "");
  return {
    key: header(m.payload, "message-id").trim().slice(0, 500) || `gmail:${m.id}`,
    from,
    people: [...new Set(peopleOf(m).map((p) => p.email))],
    subject: header(m.payload, "subject").replaceAll("\0", "").slice(0, 500),
    body: ownWords(text).slice(0, MAX_BODY),
    sentAt: new Date(Number(m.internalDate)),
  };
}
