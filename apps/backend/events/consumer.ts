import { insertEventSubReconnect } from "../database/db";
import type { NewEventSubReconnect } from "../database/schema";
import logger from "../logger";
import { eventsubReconnectsTotal, natsEventsConsumedTotal } from "../metrics";
import { EVENTS_SUBJECT_PREFIX } from "../nats";
import { beginEventMessage, completeEventMessage, releaseEventMessage } from "./dedupe";
import { handleKickEvent } from "./kick";
import { handleTwitchEvent, handleTwitchRevocation } from "./twitch";

const log = logger.getSubLogger({ name: "events:consumer" });

interface ProviderEventEnvelope {
  version: 1;
  platform: "twitch" | "kick";
  messageId: string;
  receivedAt: string;
}

interface TwitchNotificationEnvelope extends ProviderEventEnvelope {
  platform: "twitch";
  payload: any;
}

interface TwitchRevocationEnvelope extends ProviderEventEnvelope {
  platform: "twitch";
  subscription: any;
}

interface TwitchReconnectEnvelope {
  platform: "twitch";
  record: NewEventSubReconnect;
}

interface KickNotificationEnvelope extends ProviderEventEnvelope {
  platform: "kick";
  eventType: string;
  payload: any;
}

const TWITCH_SUBJECT = `${EVENTS_SUBJECT_PREFIX}.twitch`;
const TWITCH_REVOCATION_SUBJECT = `${EVENTS_SUBJECT_PREFIX}.twitch.revocation`;
const TWITCH_RECONNECT_SUBJECT = `${EVENTS_SUBJECT_PREFIX}.twitch.reconnect`;
const KICK_SUBJECT = `${EVENTS_SUBJECT_PREFIX}.kick`;

/**
 * Single JetStream entry point: durable delivery keeps events while the bot is
 * restarting, and the dedupe map protects against at-least-once redelivery.
 */
export async function handleProviderEvent(subject: string, rawPayload: unknown): Promise<void> {
  if (subject === TWITCH_RECONNECT_SUBJECT) {
    const envelope = rawPayload as TwitchReconnectEnvelope;
    log.info("Twitch reconnect event received", {
      subject,
      reason: envelope.record.reason,
      status: envelope.record.status,
      attempt: envelope.record.attempt,
    });
    await insertEventSubReconnect(envelope.record);
    eventsubReconnectsTotal.inc({
      reason: envelope.record.reason,
      status: envelope.record.status,
    });
    return;
  }

  if (subject === TWITCH_REVOCATION_SUBJECT) {
    const envelope = rawPayload as TwitchRevocationEnvelope;
    log.info("Twitch revocation event received", {
      subject,
      message_id: envelope.messageId,
      subscription_type: envelope.subscription?.type,
      broadcaster_user_id: envelope.subscription?.condition?.broadcaster_user_id,
    });
    const key = `twitch:${envelope.messageId}`;
    if (!beginEventMessage(key)) return;
    try {
      await handleTwitchRevocation(envelope.subscription);
      completeEventMessage(key);
    } catch (error) {
      releaseEventMessage(key);
      throw error;
    }
    return;
  }

  if (subject === TWITCH_SUBJECT) {
    const envelope = rawPayload as TwitchNotificationEnvelope;
    log.info("Twitch event received", {
      subject,
      message_id: envelope.messageId,
      received_at: envelope.receivedAt,
      subscription_type: envelope.payload?.subscription?.type,
      broadcaster_user_id: envelope.payload?.event?.broadcaster_user_id,
      event_id: envelope.payload?.event?.id,
    });
    const key = `twitch:${envelope.messageId}`;
    if (!beginEventMessage(key)) {
      log.warn("duplicate Twitch event skipped", { message_id: envelope.messageId });
      natsEventsConsumedTotal.inc({ subject, status: "duplicate" });
      return;
    }
    try {
      await handleTwitchEvent(envelope.payload);
      completeEventMessage(key);
    } catch (error) {
      releaseEventMessage(key);
      throw error;
    }
    return;
  }

  if (subject === KICK_SUBJECT) {
    const envelope = rawPayload as KickNotificationEnvelope;
    log.info("Kick event received", {
      subject,
      message_id: envelope.messageId,
      received_at: envelope.receivedAt,
      event_type: envelope.eventType,
      broadcaster_user_id: envelope.payload?.broadcaster?.user_id,
      channel_slug: envelope.payload?.broadcaster?.channel_slug,
    });
    const key = `kick:${envelope.messageId}`;
    if (!beginEventMessage(key)) {
      log.warn("duplicate Kick event skipped", { message_id: envelope.messageId });
      natsEventsConsumedTotal.inc({ subject, status: "duplicate" });
      return;
    }
    try {
      await handleKickEvent(envelope.eventType, envelope.payload);
      completeEventMessage(key);
    } catch (error) {
      releaseEventMessage(key);
      throw error;
    }
    return;
  }

  log.warn("ignoring unknown provider event subject", { subject });
}
