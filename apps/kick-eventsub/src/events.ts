import { EVENTS_SUBJECT_PREFIX, publishEvent } from "./nats";

export async function publishKickNotification(
  messageId: string,
  eventType: string,
  payload: unknown,
): Promise<void> {
  const eventPayload = payload as {
    broadcaster?: { user_id?: number; channel_slug?: string };
    is_live?: boolean;
  } | undefined;
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.kick`, {
    version: 1,
    platform: "kick",
    messageId,
    eventType,
    receivedAt: new Date().toISOString(),
    payload,
  }, messageId, {
    kind: "notification",
    event_type: eventType,
    broadcaster_user_id: eventPayload?.broadcaster?.user_id,
    channel_slug: eventPayload?.broadcaster?.channel_slug,
    is_live: eventPayload?.is_live,
  });
}
