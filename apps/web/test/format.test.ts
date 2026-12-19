import { describe, expect, it } from "vitest";
import { ago, day, money } from "@/lib/format";

describe("format", () => {
  it("shows dates in UTC", () => expect([day("2026-12-19"), day("2026-12-19T23:59:00Z")]).toEqual(["19 Dec", "19 Dec"]));
  it("shows money with and without a currency", () =>
    expect([money("84000.00", "USD"), money("1200.00", null), money(null, "USD")]).toEqual(["$84,000", "1,200", "—"]));
  it("shows how long ago", () => {
    const now = +new Date("2026-12-19T12:00:00Z");
    const at = (h: number) => ago(new Date(now - h * 3_600_000).toISOString(), now);
    expect([at(0.5), at(1), at(47), at(72)]).toEqual(["just now", "1 hour ago", "47 hours ago", "3 days ago"]);
  });
});
