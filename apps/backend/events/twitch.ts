import {
  sendTwitchStreamCategoryChangedNotificationToUsers,
  sendTwitchStreamOfflineNotificationToUsers,
  sendTwitchStreamOnlineNotificationToUsers,
  sendTwitchStreamTitleChangedNotificationToUsers,
} from "../bot/bot_sender";
import {
  backfillTwitchStream,
  finishTwitchStream,
  getChannelByChannelIdAndPlatform,
  startTwitchStream,
  updateTwitchStream,
} from "../database/db";
import logger from "../logger";
import { resubscribeRevoked } from "../provider_subscriptions";
import { getChannelInfo, getStreamsByUserIds } from "../twitchAPI/users";

const log = logger.getSubLogger({ name: "events:twitch" });

/**
 * Processes a Twitch EventSub notification delivered by the twitch-eventsub
 * service. Transport concerns (WebSocket/conduit, webhook verification,
 * subscription bookkeeping) stay in that service; this handler only owns the
 * database and Telegram side effects.
 */
export async function handleTwitchEvent(payload: any): Promise<void> {
  const type: string = payload.subscription.type;
  const event = payload.event;
  const channelId = Number(event?.broadcaster_user_id);

  // EventSub subscriptions can outlive a channel's database record (for
  // example after a manual cleanup). Ignore them before touching stream state
  // or logs, both of which correctly reference the channel with a FK.
  if (!Number.isSafeInteger(channelId) || channelId <= 0) {
    log.warn("ignoring Twitch event with invalid broadcaster id", {
      type,
      broadcaster_id: event?.broadcaster_user_id,
    });
    return;
  }
  const channel = await getChannelByChannelIdAndPlatform(channelId, "twitch");
  if (!channel) {
    log.warn("ignoring Twitch event for unknown channel", { type, channel_id: channelId });
    return;
  }

  switch (type) {
    case "stream.online": {
      const streamData = await getChannelInfo(payload.event.broadcaster_user_id);
      log.info("Twitch stream online", {
        channel_id: channelId,
        channel_name: payload.event.broadcaster_user_name,
        stream_id: payload.event.id,
        title: streamData?.title,
        category: streamData?.game_name,
      });
      // Notify only when the session is genuinely new: duplicate/adopted/
      // outdated means the stream was already recorded.
      const sessionState = await startTwitchStream(
        channelId,
        String(payload.event.id),
        streamData?.title ?? "",
        streamData?.game_name ?? "Без категории",
        payload.event.started_at ?? new Date().toISOString(),
      );
      if (sessionState === "created" || sessionState === "replaced") {
        await sendTwitchStreamOnlineNotificationToUsers(
          channelId,
          payload.event.broadcaster_user_name,
          streamData,
          String(payload.event.id),
        );
      }
      break;
    }
    case "stream.offline": {
      log.info("Twitch stream offline", {
        channel_id: channelId,
        channel_name: payload.event.broadcaster_user_name,
        stream_id: payload.event.id,
      });
      // Compare the event's stream id with the active session: a delayed
      // offline for a previous stream must not close the current one.
      const result = await finishTwitchStream(
        channelId,
        payload.event.id ? String(payload.event.id) : undefined,
      );
      if (result.outcome === "stream_mismatch") break;
      if (result.outcome === "no_session") {
        // The stream was never recorded (for example the bot restarted while
        // live and channel.update never arrived) — notify without metadata.
        log.info("no active stream session for offline, sending plain notification", {
          channel_id: channelId,
        });
      }
      await sendTwitchStreamOfflineNotificationToUsers(
        channelId,
        payload.event.broadcaster_user_name,
        result.outcome === "closed" ? result.summary : undefined,
      );
      break;
    }
    case "channel.update": {
      const newTitle = event.title ?? "";
      log.info("Twitch channel updated", {
        channel_id: channelId,
        channel_name: event.broadcaster_user_name,
        title: newTitle,
        category: event.category_name,
      });
      const newCategory = event.category_name ?? "Без категории";
      const changes = await updateTwitchStream(channelId, newTitle, newCategory);
      let titleChanged = changes.titleChanged;
      let categoryChanged = changes.categoryChanged;

      if (!changes.hadActiveSession) {
        // No session baseline (for example the bot restarted mid-stream).
        // Restore the session without notifications: channel.update also fires
        // for language/content labels, so the changed field is ambiguous.
        const [live] = await getStreamsByUserIds([channelId]);
        if (live) {
          await backfillTwitchStream(channelId, String(live.id), newTitle, newCategory, live.started_at);
        }
      } else if (titleChanged || categoryChanged) {
        // If the channel is actually offline, close the stale session silently.
        const [live] = await getStreamsByUserIds([channelId]);
        if (!live) {
          await finishTwitchStream(channelId);
          titleChanged = false;
          categoryChanged = false;
        }
      }

      if (titleChanged) {
        await sendTwitchStreamTitleChangedNotificationToUsers(channelId, event.broadcaster_user_name, newTitle);
      }
      if (categoryChanged) {
        await sendTwitchStreamCategoryChangedNotificationToUsers(channelId, event.broadcaster_user_name, newCategory);
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Twitch revoked a subscription (permission loss, broadcaster disconnect,
 * expired authorization). The service cannot inspect followers, so the backend
 * decides whether the subscription still has an audience and asks it to
 * subscribe again.
 */
export async function handleTwitchRevocation(subscription: any): Promise<void> {
  await resubscribeRevoked(subscription);
}
