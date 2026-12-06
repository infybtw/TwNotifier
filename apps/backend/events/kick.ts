import {
  sendKickStreamfflineNotificationToUsers,
  sendKickStreamOnlineNotificationToUsers,
  sendKickStreamTitleChangedNotificationToUsers,
  sendKickStreamCategoryChangedNotificationToUsers,
} from "../bot/bot_sender";
import { finishKickStream, getChannelByChannelIdAndPlatform, startKickStream, updateKickStream } from "../database/db";
import { getKickChannelByUsername } from "../kickAPI/users";
import logger from "../logger";

const log = logger.getSubLogger({ name: "events:kick" });

interface KickBroadcasterPayload {
  broadcaster: {
    is_anonymous: boolean;
    user_id: number;
    username: string;
    is_verified: boolean;
    profile_picture: string;
    channel_slug: string;
    identity: null;
  };
}

interface KickStatusPayload extends KickBroadcasterPayload {
  is_live: boolean;
  title: string;
  started_at: string;
  ended_at: string | null;
}

interface KickMetadataPayload extends KickBroadcasterPayload {
  metadata: {
    title: string;
    language: string;
    has_mature_content: boolean;
    category: { id: number; name: string; thumbnail: string } | null;
  };
}

type KickWebhookPayload = KickStatusPayload | KickMetadataPayload;

/**
 * Processes a verified Kick webhook delivered by the kick-eventsub service.
 * Signature verification, dedupe and the HTTP endpoint live in that service.
 */
export async function handleKickEvent(eventType: string, payload: KickWebhookPayload): Promise<void> {
  const channelId = payload.broadcaster.user_id;
  if (!await getChannelByChannelIdAndPlatform(channelId, "kick")) {
    log.warn("ignoring Kick event for unknown channel", { eventType, channel_id: channelId });
    return;
  }
  switch (eventType) {
    case "livestream.status.updated":
      if (!("is_live" in payload)) throw new Error("Invalid Kick status payload");
      log.info("Kick stream status updated", {
        channel_id: channelId,
        channel_slug: payload.broadcaster.channel_slug,
        is_live: payload.is_live,
        title: payload.title,
        started_at: payload.started_at,
        ended_at: payload.ended_at,
      });
      switch (payload.is_live) {
        case true: {
          // Notify only when the session is genuinely new: status.updated also
          // arrives when metadata of an already-live stream changes.
          const channel = (await getKickChannelByUsername(payload.broadcaster.channel_slug)).data?.[0];
          const isNewStream = await startKickStream(
            channelId,
            payload.title,
            payload.started_at,
            channel?.stream?.is_live ? channel.category?.name ?? "Без категории" : undefined,
          );
          if (isNewStream) {
            await sendKickStreamOnlineNotificationToUsers(
              payload.broadcaster.user_id,
              payload.broadcaster.channel_slug,
              payload.title,
              {
                avatarUrl: payload.broadcaster.profile_picture,
                displayName: payload.broadcaster.username,
              },
            );
          }
          break;
        }
        case false: {
          const finishResult = await finishKickStream(
            payload.broadcaster.user_id,
            payload.started_at,
            payload.ended_at ?? undefined,
          );
          if (finishResult.outcome === "stream_mismatch") break;
          if (finishResult.outcome === "no_session") {
            // The stream was never recorded (for example the bot restarted
            // while live) — notify without metadata.
            log.info("no active kick stream session for offline, sending plain notification", {
              channel_id: payload.broadcaster.user_id,
            });
          }
          await sendKickStreamfflineNotificationToUsers(
            payload.broadcaster.user_id,
            payload.broadcaster.channel_slug,
            finishResult.outcome === "closed" ? finishResult.durationMs : undefined,
          );
          break;
        }
        default:
          break;
      }
      break;
    case "livestream.metadata.updated": {
      if (!("metadata" in payload)) throw new Error("Invalid Kick metadata payload");
      log.info("Kick stream metadata updated", {
        channel_id: channelId,
        channel_slug: payload.broadcaster.channel_slug,
        title: payload.metadata.title,
        category: payload.metadata.category?.name,
        language: payload.metadata.language,
      });
      // The event also arrives while offline; it does not prove a live stream.
      const channel = (await getKickChannelByUsername(payload.broadcaster.channel_slug)).data?.[0];
      if (!channel) throw new Error("Could not fetch Kick channel for metadata update");
      if (!channel.stream?.is_live) break;
      const title = payload.metadata.title;
      const category = payload.metadata.category?.name ?? "Без категории";
      const startedAt = channel.stream.start_time;
      if (!startedAt || !Number.isFinite(new Date(startedAt).getTime())) {
        throw new Error("Missing valid Kick stream start time");
      }
      const changes = await updateKickStream(channelId, title, category, startedAt);
      if (!changes.hadActiveSession) {
        // No baseline (for example the bot connected mid-stream): store the
        // metadata without notifications and without a false start alert.
        await startKickStream(channelId, title, startedAt, category);
        break;
      }
      if (changes.titleChanged) {
        await sendKickStreamTitleChangedNotificationToUsers(channelId, payload.broadcaster.channel_slug, title);
      }
      if (changes.categoryChanged) {
        await sendKickStreamCategoryChangedNotificationToUsers(channelId, payload.broadcaster.channel_slug, category);
      }
      break;
    }
    default:
      log.warn("unhandled Kick event type", { eventType });
  }
}
