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
  const eventPayload = payload as { subscription?: { type?: string }; event?: { id?: string; broadcaster_user_id?: string } } | undefined;
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.twitch`, {
    version: 1,
    platform: "twitch",
    messageId,
    receivedAt: new Date().toISOString(),
    payload,
  }, messageId, {
    kind: "notification",
    subscription_type: eventPayload?.subscription?.type,
    broadcaster_user_id: eventPayload?.event?.broadcaster_user_id,
    event_id: eventPayload?.event?.id,
  });
}

export async function publishTwitchRevocation(messageId: string, subscription: unknown): Promise<void> {
  const revoked = subscription as { type?: string; condition?: { broadcaster_user_id?: string } } | undefined;
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.twitch.revocation`, {
    version: 1,
    platform: "twitch",
    messageId,
    receivedAt: new Date().toISOString(),
    subscription,
  }, messageId, {
    kind: "revocation",
    subscription_type: revoked?.type,
    broadcaster_user_id: revoked?.condition?.broadcaster_user_id,
  });
}

/** Reconnect diagnostics are persisted by the backend, not this service. */
export async function publishTwitchReconnect(record: TwitchReconnectRecord): Promise<void> {
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.twitch.reconnect`, {
    version: 1,
    platform: "twitch",
    receivedAt: new Date().toISOString(),
    record,
  }, `twitch-reconnect-${record.started_at}-${record.attempt}`, {
    kind: "reconnect",
    reconnect_reason: record.reason,
    reconnect_status: record.status,
    attempt: record.attempt,
  });
}
