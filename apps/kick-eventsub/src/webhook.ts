import { beginEventMessage, completeEventMessage, releaseEventMessage } from "./dedupe";
import { publishKickNotification } from "./events";
import { getKickPublicKey } from "./publicKey";
import { verifyKickWebhook } from "./verifyWebhook";
import logger from "./logger";
import { kickWebhooksReceivedTotal } from "./metrics";

const log = logger.getSubLogger({ name: "kick-eventsub:webhook" });

export interface HandleKickWebhookParams {
  rawBody: string;
  headers: Headers;
}

export interface HandleKickWebhookResult {
  status: number;
  body: { ok: true } | { error: string };
}

export async function handleKickWebhook({
  rawBody,
  headers,
}: HandleKickWebhookParams): Promise<HandleKickWebhookResult> {
  const messageId = headers.get("kick-event-message-id");
  const timestamp = headers.get("kick-event-message-timestamp");
  const signature = headers.get("kick-event-signature");
  const eventType = headers.get("kick-event-type");

  if (!messageId || !timestamp || !signature || !eventType) {
    kickWebhooksReceivedTotal.inc({ event_type: eventType ?? "unknown", result: "missing_headers" });
    return { status: 400, body: { error: "Missing required Kick headers" } };
  }

  const publicKey = await getKickPublicKey();
  const isValid = verifyKickWebhook({ messageId, timestamp, signature }, rawBody, publicKey);

  if (!isValid) {
    kickWebhooksReceivedTotal.inc({ event_type: eventType, result: "invalid_signature" });
    return { status: 401, body: { error: "Invalid signature" } };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    log.error("invalid Kick webhook payload", {
      message_id: messageId,
      event_type: eventType,
      error_message: err instanceof Error ? err.message : String(err),
    });
    kickWebhooksReceivedTotal.inc({ event_type: eventType, result: "error" });
    throw err;
  }

  const eventPayload = payload as {
    broadcaster?: { user_id?: number; channel_slug?: string };
    is_live?: boolean;
  };
  log.info("Kick event received", {
    transport: "webhook",
    message_id: messageId,
    event_type: eventType,
    broadcaster_user_id: eventPayload?.broadcaster?.user_id,
    channel_slug: eventPayload?.broadcaster?.channel_slug,
    is_live: eventPayload?.is_live,
  });

  if (!beginEventMessage(messageId)) {
    log.warn("duplicate Kick webhook skipped", { messageId, eventType });
    kickWebhooksReceivedTotal.inc({ event_type: eventType, result: "duplicate" });
    return { status: 200, body: { ok: true } };
  }

  try {
    await publishKickNotification(messageId, eventType, payload);
  } catch (err) {
    // Release the id so Kick's retry is processed instead of being swallowed.
    releaseEventMessage(messageId);
    kickWebhooksReceivedTotal.inc({ event_type: eventType, result: "error" });
    throw err;
  }
  completeEventMessage(messageId);
  kickWebhooksReceivedTotal.inc({ event_type: eventType, result: "published" });

  return { status: 200, body: { ok: true } };
}
