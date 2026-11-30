import { EVENTS_SUBJECT_PREFIX, publishEvent } from "./nats";

export async function publishKickNotification(
  messageId: string,
  eventType: string,
  payload: unknown,
): Promise<void> {
  await publishEvent(`${EVENTS_SUBJECT_PREFIX}.kick`, {
    version: 1,
    platform: "kick",
    messageId,
    eventType,
    receivedAt: new Date().toISOString(),
    payload,
  }, messageId);
}
