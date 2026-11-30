export const KICK_CLIENT_ID: string = String(process.env.KICK_CLIENT_ID);
export const KICK_CLIENT_SECRET: string = String(process.env.KICK_CLIENT_SECRET);
export const KICK_API: string = String(process.env.KICK_API);
export const KICK_OAUTH: string = String(process.env.KICK_OAUTH);

export const KICK_GRPC_PORT: number = Number(process.env.KICK_GRPC_PORT || 3011);
/** Public provider webhook listener (also serves /health). */
export const KICK_WEBHOOK_PATH = "/webhook/kick" as const;
export const KICK_HTTP_PORT: number = Number(process.env.KICK_HTTP_PORT || 3013);

export const NATS_URL: string = process.env.NATS_URL || "nats://nats:4222";
export const NATS_EVENTS_STREAM: string = process.env.NATS_EVENTS_STREAM || "TWN_EVENTS";

export let KICK_APP_TOKEN: string;

export async function setKickAppToken(appToken: string): Promise<void> {
  KICK_APP_TOKEN = appToken;
}
