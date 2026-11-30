import { EVENTS_SUBJECT_PREFIX, publishEvent } from "./nats";

export interface TwitchReconnectRecord {
  started_at: string;
  finished_at: string;
  reason: string;
  status: string;
  attempt: number;
  delay_ms: number;
  close_code?: number;
  close_reason?: string;
  details?: string;
  previous_session_id?: string;
  session_id?: string;
  error?: string;
}

export async function publishTwitchNotification(messageId: string, payload: unknown): Promise<void> {
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.twitch`, {
    version: 1,
    platform: "twitch",
    messageId,
    receivedAt: new Date().toISOString(),
    payload,
  }, messageId);
}

export async function publishTwitchRevocation(messageId: string, subscription: unknown): Promise<void> {
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.twitch.revocation`, {
    version: 1,
    platform: "twitch",
    messageId,
    receivedAt: new Date().toISOString(),
    subscription,
  }, messageId);
}

/** Reconnect diagnostics are persisted by the backend, not this service. */
export async function publishTwitchReconnect(record: TwitchReconnectRecord): Promise<void> {
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.twitch.reconnect`, {
    version: 1,
    platform: "twitch",
    receivedAt: new Date().toISOString(),
    record,
  }, `twitch-reconnect-${record.started_at}-${record.attempt}`);
}
