import { randomUUID } from "node:crypto";
import { TWITCH_WEBHOOK_SECRET } from "./config";
import { beginEventMessage, completeEventMessage, releaseEventMessage } from "./dedupe";
import { publishTwitchNotification, publishTwitchRevocation } from "./events";
import logger from "./logger";
import { twitchEventsReceivedTotal } from "./metrics";
import { verifyTwitchWebhook } from "./verifyWebhook";

const log = logger.getSubLogger({ name: "twitch-eventsub:webhook" });

export interface HandleTwitchWebhookParams {
  rawBody: string;
  headers: Headers;
}

export interface HandleTwitchWebhookResult {
  status: number;
  body: string;
}

export async function handleTwitchWebhook({
  rawBody,
  headers,
}: HandleTwitchWebhookParams): Promise<HandleTwitchWebhookResult> {
  const messageId = headers.get("twitch-eventsub-message-id");
  const timestamp = headers.get("twitch-eventsub-message-timestamp");
  const signature = headers.get("twitch-eventsub-message-signature");
  const messageType = headers.get("twitch-eventsub-message-type");

  if (!messageId || !timestamp || !signature || !messageType) {
    twitchEventsReceivedTotal.inc({ transport: "webhook", type: "unknown", result: "missing_headers" });
    return { status: 400, body: "Missing required Twitch headers" };
  }

  const isValid = verifyTwitchWebhook(
    { messageId, timestamp, signature },
    rawBody,
    TWITCH_WEBHOOK_SECRET,
  );

  if (!isValid) {
    log.warn("Invalid Twitch webhook signature", { messageId });
    twitchEventsReceivedTotal.inc({ transport: "webhook", type: messageType, result: "invalid_signature" });
    return { status: 403, body: "Invalid signature" };
  }

  switch (messageType) {
    case "webhook_callback_verification": {
      const payload = JSON.parse(rawBody);
      log.info("Twitch webhook callback verification", {
        subscriptionType: payload.subscription?.type,
      });
      twitchEventsReceivedTotal.inc({ transport: "webhook", type: "verification", result: "verified" });
      return { status: 200, body: payload.challenge };
    }

    case "notification": {
      const payload = JSON.parse(rawBody);
      const subscriptionType = String(payload.subscription?.type ?? "unknown");
      log.info("Twitch event received", {
        transport: "webhook",
        message_id: messageId,
        subscription_type: subscriptionType,
        broadcaster_user_id: payload.event?.broadcaster_user_id,
        event_id: payload.event?.id,
      });
      if (!beginEventMessage(messageId)) {
        log.warn("Duplicate Twitch webhook notification skipped", {
          messageId,
          subscriptionType,
        });
        twitchEventsReceivedTotal.inc({ transport: "webhook", type: subscriptionType, result: "duplicate" });
        return { status: 200, body: "" };
      }
      try {
        await publishTwitchNotification(messageId, payload);
      } catch (err) {
        // Return 500 so Twitch retries; release the id so the retry is not
        // swallowed as a duplicate.
        releaseEventMessage(messageId);
        twitchEventsReceivedTotal.inc({ transport: "webhook", type: subscriptionType, result: "error" });
        throw err;
      }
      completeEventMessage(messageId);
      twitchEventsReceivedTotal.inc({ transport: "webhook", type: subscriptionType, result: "published" });
      return { status: 200, body: "" };
    }

    case "revocation": {
      const payload = JSON.parse(rawBody);
      log.warn("Twitch subscription revoked", {
        subscriptionType: payload.subscription?.type,
        status: payload.subscription?.status,
      });
      await publishTwitchRevocation(messageId || randomUUID(), payload.subscription);
      twitchEventsReceivedTotal.inc({ transport: "webhook", type: "revocation", result: "published" });
      return { status: 200, body: "" };
    }

    default:
      log.warn("Unknown Twitch webhook message type", { messageType });
      return { status: 200, body: "" };
  }
}
