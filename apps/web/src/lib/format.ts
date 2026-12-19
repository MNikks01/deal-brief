/** Dates are shown in UTC, the clock the due dates were worked out in. "2026-12-19" or a full time becomes "19 Dec". */
export const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** "84000.00", "USD" becomes "$84,000". Without a currency, only the number. */
export function money(amount: string | null, currency: string | null): string {
  if (amount === null) return "—";
  const style: Intl.NumberFormatOptions = currency ? { style: "currency", currency } : {};
  return Number(amount).toLocaleString("en-US", { ...style, maximumFractionDigits: 0 });
}

/** "just now", "5 hours ago", "3 days ago". */
export function ago(iso: string, now: number): string {
  const hours = Math.floor((now - +new Date(iso)) / 3_600_000);
  if (hours < 1) return "just now";
  const [n, unit] = hours < 48 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}
