import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const SECRET_KEY = Buffer.alloc(32, 1).toString("base64");
const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db", SECRET_KEY };

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      PORT: 3000,
      MODEL: "claude-opus-5-5",
      GMAIL_BASE_URL: "https://gmail.googleapis.com",
      HUBSPOT_BASE_URL: "https://api.hubapi.com",
      BRIEF_DELAY_MS: 20_000,
      CONNECT_RATE_LIMIT_PER_MINUTE: 10,
    });
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it("treats empty strings as unset", () => {
    const c = loadConfig({ ...base, ANTHROPIC_API_KEY: "", GOOGLE_CLIENT_ID: "" });
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
    expect(c.GOOGLE_CLIENT_ID).toBeUndefined();
  });
  it("fails fast on bad values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: base.DATABASE_URL })).toThrow(/SECRET_KEY/);
    expect(() => loadConfig({ ...base, SECRET_KEY: "c2hvcnQ=" })).toThrow(/at least 32 bytes/);
    expect(() => loadConfig({ ...base, WORKER_CONCURRENCY: "1" })).toThrow(/WORKER_CONCURRENCY/);
  });
});
