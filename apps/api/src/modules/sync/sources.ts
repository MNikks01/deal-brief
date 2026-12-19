import type { Config } from "../../config.js";
import { Gmail } from "./gmail.js";
import { HubSpot } from "./hubspot.js";

type SourceConfig = Pick<
  Config,
  "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_TOKEN_URL" | "GMAIL_BASE_URL" | "HUBSPOT_BASE_URL" | "SOURCE_TIMEOUT_MS"
>;

/** Opens Gmail and HubSpot with this server's settings. openGmail is undefined without a Google client. */
export function sources(c: SourceConfig, signal?: AbortSignal) {
  const common = { timeoutMs: c.SOURCE_TIMEOUT_MS, ...(signal ? { signal } : {}) };
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = c;
  return {
    openGmail:
      clientId && clientSecret
        ? (refreshToken: string) =>
            Gmail.open(refreshToken, { ...common, clientId, clientSecret, baseUrl: c.GMAIL_BASE_URL, tokenUrl: c.GOOGLE_TOKEN_URL })
        : undefined,
    openHubSpot: (token: string) => new HubSpot(token, { ...common, baseUrl: c.HUBSPOT_BASE_URL }),
  };
}
