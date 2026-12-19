import { describe, expect, it } from "vitest";
import { redact } from "../../src/modules/briefs/brief.js";
import { SecretBox } from "../../src/lib/secrets.js";
import { cleanEmail, htmlToText, isNoise, isUs, ownWords, parseAddresses, toMail, type GmailMessage } from "../../src/modules/sync/mail.js";

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const message = (headers: Record<string, string>, payload: Partial<GmailMessage["payload"]> = {}): GmailMessage => ({
  id: "a1",
  labelIds: ["INBOX"],
  internalDate: "1797600000000",
  payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })), ...payload },
});

describe("addresses", () => {
  it("reads names, quoted commas and bare addresses, and drops what is not an address", () => {
    expect(parseAddresses('"Rao, Priya" <Priya@Acme.com>, dev@acme.com, undisclosed-recipients:;')).toEqual([
      { email: "priya@acme.com", name: "Rao, Priya" },
      { email: "dev@acme.com", name: null },
    ]);
    expect(parseAddresses("")).toEqual([]);
  });
  it("never lets search syntax through as an address", () => {
    expect(cleanEmail("a@b.com} OR {from:ceo@b.com")).toBeUndefined();
    expect(cleanEmail("no-at-sign")).toBeUndefined();
  });
  it("counts colleagues as us, but not strangers on a shared mail provider", () => {
    expect(isUs("jon@north.example", "maya@north.example")).toBe(true);
    expect(isUs("priya@acme.com", "maya@north.example")).toBe(false);
    expect(isUs("buyer@gmail.com", "rep@gmail.com")).toBe(false);
  });
});

describe("message text", () => {
  it.each([
    [
      "a wrapped attribution line",
      "Yes, go ahead.\n\nOn Tue, 9 Dec 2026 at 10:00, Maya Lindqvist\n<maya@north.example> wrote:\n> Can you send it by Friday?",
    ],
    ["an Outlook header block", "Yes, go ahead.\n\nFrom: Maya <maya@north.example>\nSent: Tuesday\nCan you send it by Friday?"],
    ["a forwarded message", "Yes, go ahead.\n\n---- Original Message ----\nCan you send it by Friday?"],
    ["a signature", "Yes, go ahead.\n-- \nPriya Rao\n+44 20 7946 0000"],
  ])("keeps only what the sender wrote: %s", (_name, text) => {
    expect(ownWords(text)).toBe("Yes, go ahead.");
  });
  it("does not cut a sentence that starts with On", () => {
    expect(ownWords("On Friday we meet the board.\nThen we decide.")).toBe("On Friday we meet the board.\nThen we decide.");
  });
  it("turns HTML into text without scripts, styles or the quoted thread", () => {
    const html = "<style>p{}</style><p>Tom &amp; I agree&#33;</p><script>x()</script><div>Next week.</div><blockquote>old</blockquote>";
    expect(htmlToText(html).trim()).toBe("Tom & I agree!\nNext week.");
  });
  it.each([
    ["letters", "x".repeat(500_000)],
    ["open tags", "<".repeat(500_000)],
    ["open style tags", "<style>".repeat(70_000)],
    ["spaces", `1${" ".repeat(500_000)}x`],
    ["quotes", '"\\'.repeat(250_000)],
  ])("is not slowed down by 500 KB of %s", (_name, text) => {
    const started = performance.now();
    redact(ownWords(htmlToText(text)));
    parseAddresses(text.slice(0, 20_000));
    expect(performance.now() - started).toBeLessThan(1_500);
  });
  it("falls back to HTML when there is no plain part, and ignores attached text files", () => {
    const m = message(
      { From: "Priya <priya@acme.com>", To: "maya@north.example", "Message-ID": "<x@y>" },
      {
        mimeType: "multipart/mixed",
        parts: [
          { mimeType: "text/plain", filename: "notes.txt", body: { data: b64("attachment") } },
          { mimeType: "text/html", filename: "", body: { data: b64("<p>Real text</p>") } },
        ],
      },
    );
    expect(toMail(m)).toMatchObject({ key: "<x@y>", body: "Real text", people: ["priya@acme.com", "maya@north.example"] });
  });
  it("skips drafts, spam and automatic replies", () => {
    expect(isNoise(message({ "Auto-Submitted": "auto-replied" }))).toBe(true);
    expect(isNoise(message({ Precedence: "bulk" }))).toBe(true);
    expect(isNoise({ ...message({}), labelIds: ["DRAFT"] })).toBe(true);
    expect(isNoise(message({ "Auto-Submitted": "no" }))).toBe(false);
  });
});

describe("SecretBox", () => {
  const box = new SecretBox(Buffer.alloc(32, 7).toString("base64"));
  it("round-trips, and refuses a value moved to another row or changed", () => {
    const sealed = box.encrypt("refresh-token", "1:gmail:a@b.c");
    expect(sealed).not.toContain("refresh");
    expect(box.decrypt(sealed, "1:gmail:a@b.c")).toBe("refresh-token");
    expect(() => box.decrypt(sealed, "2:gmail:a@b.c")).toThrow();
    expect(() => box.decrypt(`A${sealed.slice(1)}`, "1:gmail:a@b.c")).toThrow();
  });
});
