import { beginEventMessage, completeEventMessage, releaseEventMessage } from "./dedupe";
import { publishKickNotification } from "./events";
import { getKickPublicKey } from "./publicKey";
import { verifyKickWebhook } from "./verifyWebhook";
import logger from "./logger";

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
    return { status: 400, body: { error: "Missing required Kick headers" } };
  }

  const publicKey = await getKickPublicKey();
  const isValid = verifyKickWebhook({ messageId, timestamp, signature }, rawBody, publicKey);

  if (!isValid) {
    return { status: 401, body: { error: "Invalid signature" } };
  }

  if (!beginEventMessage(messageId)) {
    log.warn("duplicate Kick webhook skipped", { messageId, eventType });
    return { status: 200, body: { ok: true } };
  }

  try {
    const payload = JSON.parse(rawBody);
    await publishKickNotification(messageId, eventType, payload);
  } catch (err) {
    // Release the id so Kick's retry is processed instead of being swallowed.
    releaseEventMessage(messageId);
    throw err;
  }
  completeEventMessage(messageId);

  return { status: 200, body: { ok: true } };
}
