export const CLIENT_ID: string = String(process.env.CLIENT_ID);
export const CLIENT_SECRET: string = String(process.env.CLIENT_SECRET);
export const BOT_USER_ID: string = String(process.env.BOT_USER_ID);

export const TWITCH_WS: string = String(process.env.TWITCH_WS);
export const TWITCH_HELIX: string = String(process.env.TWITCH_HELIX);
export const TWITCH_OAUTH: string = String(process.env.TWITCH_OAUTH);

export const SHARD_COUNT: number = Number(process.env.SHARD_COUNT || 1);
export const TWITCH_EVENT_TRANSPORT: string = process.env.TWITCH_EVENT_TRANSPORT || "";
/** Static webhook endpoint — not configurable via .env. */
export const TWITCH_WEBHOOK_PATH = "/webhook/twitch" as const;
export const TWITCH_WEBHOOK_SECRET: string = process.env.TWITCH_WEBHOOK_SECRET || "";
export const BOT_URL: string = process.env.BOT_URL || "";
export const TWITCH_GRPC_PORT: number = Number(process.env.TWITCH_GRPC_PORT || 3010);
/** Public provider webhook listener (also serves /health). */
export const TWITCH_HTTP_PORT: number = Number(process.env.TWITCH_HTTP_PORT || 3012);

export const NATS_URL: string = process.env.NATS_URL || "nats://nats:4222";
export const NATS_EVENTS_STREAM: string = process.env.NATS_EVENTS_STREAM || "TWN_EVENTS";

export let APP_TOKEN: string;
export let CONDUIT_ID: string;

export async function setAppToken(appToken: string): Promise<void> {
  APP_TOKEN = appToken;
}

export async function setConduitId(conduitId: string): Promise<void> {
  CONDUIT_ID = conduitId;
}
