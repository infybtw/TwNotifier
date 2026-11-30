export const CLIENT_ID: string = String(process.env.CLIENT_ID);
export const CLIENT_SECRET: string = String(process.env.CLIENT_SECRET);
export const BOT_USER_ID: string = String(process.env.BOT_USER_ID);

export const KICK_CLIENT_ID: string = String(process.env.KICK_CLIENT_ID)
export const KICK_CLIENT_SECRET: string = String(process.env.KICK_CLIENT_SECRET)

export const HTTP_SERVER_PORT: number = Number(process.env.HTTP_SERVER_PORT)

export const BOT_TOKEN: string = String(process.env.BOT_TOKEN);
/** Built from POSTGRES_* so the credentials are defined once, in the local .env. */
export const DATABASE_URL: string = (() => {
  const user = process.env.POSTGRES_USER;
  const password = process.env.POSTGRES_PASSWORD;
  const database = process.env.POSTGRES_DATABASE;
  if (!user || !password || !database) {
    throw new Error("POSTGRES_USER, POSTGRES_PASSWORD and POSTGRES_DATABASE must be set");
  }
  const host = process.env.POSTGRES_HOST || "postgres";
  const port = process.env.POSTGRES_PORT || "5432";
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
})();

export let APP_TOKEN: string;
export let KICK_APP_TOKEN: string;

export const TWITCH_HELIX: string = String(process.env.TWITCH_HELIX);
export const TWITCH_OAUTH: string = String(process.env.TWITCH_OAUTH);

/** Transport is owned by the twitch-eventsub service; kept here for the webhook proxy and admin UI labels. */
export const TWITCH_EVENT_TRANSPORT: string = process.env.TWITCH_EVENT_TRANSPORT || "";
/** Public webhook paths stay on the backend so Cloudflare Tunnel routes do not change. */
export const TWITCH_WEBHOOK_PATH = "/webhook/twitch" as const;
export const KICK_WEBHOOK_PATH = "/webhook/kick" as const;

export const KICK_API: string = String(process.env.KICK_API)
export const KICK_OAUTH: string = String(process.env.KICK_OAUTH)

// --- NATS / JetStream ---
export const NATS_URL: string = process.env.NATS_URL || "nats://nats:4222";
export const NATS_EVENTS_STREAM: string = process.env.NATS_EVENTS_STREAM || "TWN_EVENTS";
/** Durable JetStream consumer name. Keep stable between releases. */
export const NATS_CONSUMER: string = process.env.NATS_CONSUMER || "twn-backend";
/** Core NATS request timeout for provider subscription RPC calls. */
export const NATS_RPC_TIMEOUT_MS: number = Number(process.env.NATS_RPC_TIMEOUT_MS || 120_000);

export const DBX_URL: string = process.env.DBX_URL || "https://twn.infybtw.dev/dbx"

export const DEFAULT_LANGUAGE: string = process.env.DEFAULT_LANGUAGE || "ru"

// --- Telegram Mini App / REST API ---
/** Public HTTPS URL of the Mini App (used for launch links). */
export const WEB_APP_URL: string = process.env.WEB_APP_URL || ""
/** Bot username without the leading @, used to build share/deep links. */
export const BOT_USERNAME: string = (process.env.BOT_USERNAME || "").replace(/^@/, "")
/** Server-side session lifetime in seconds. */
export const SESSION_TTL_SECONDS: number = Number(process.env.SESSION_TTL_SECONDS || 3600)
/** Maximum age of a verified initData payload in seconds. */
export const INIT_DATA_MAX_AGE_SECONDS: number = Number(process.env.INIT_DATA_MAX_AGE_SECONDS || 300)
/** Allowed clock skew into the future for initData auth_date, in seconds. */
export const INIT_DATA_FUTURE_SKEW_SECONDS: number = Number(process.env.INIT_DATA_FUTURE_SKEW_SECONDS || 30)
/** Requests per minute per client for authentication and mutations. */
export const API_RATE_LIMIT_PER_MINUTE: number = Number(process.env.API_RATE_LIMIT_PER_MINUTE || 60)
/** Maximum accepted initData body size in bytes. */
export const INIT_DATA_MAX_BYTES: number = Number(process.env.INIT_DATA_MAX_BYTES || 8192)
/** URL prefix for all Mini App REST API routes. */
export const API_PATH: string = (() => {
  const path = (process.env.API_PATH || "/api/v1").trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("?") || path.includes("#")) {
    throw new Error("API_PATH must start with a single '/' and must not contain a query or fragment");
  }
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
})();
/** Comma-separated browser origins permitted to call the REST API. */
export const CORS_ORIGINS: string[] = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

export const STARTUP_TIME = Date.now();

export async function setAppToken(appToken: string): Promise<void> {
  APP_TOKEN = appToken;
}

export async function setKickAppToken(appToken: string): Promise<void>{
  KICK_APP_TOKEN = appToken;
}
