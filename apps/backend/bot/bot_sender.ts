import { GrammyError, HttpError, InlineKeyboard, InputFile } from "grammy";
import { getAdmins, getChannelFollowersByChannelIdAndPlatform, getSettingsStateByUserId, getUsersForNotifications, insertStreamLog, recordUserNotification, setBotBlockedStateByUserId, StreamSummary, UserNotificationStatus } from "../database/db";
import { t, Locale } from "../i18n";
import logger from "../logger";
import type { UserSettings } from "../database/schema";
import { formatDuration } from "../utils/time";
import { getStreamPreviewUrl, waitForStreamPreview } from "../twitchAPI/users";
import { fetchAvailableKickStreamPreview, getKickStreamPreviewUrl, waitForKickStreamPreview } from "../kickAPI/users";
import { generateKickStreamPlaceholder } from "../services/kick_placeholder";
import { botInstance as bot } from "./bot";
import {
  cancelKickPreviewRefresh,
  downloadKickPreviewBytes,
  scheduleKickPreviewRefresh,
  type KickPlaceholderMessage,
  type KickPreviewRefreshDeps,
} from "./kick_preview_refresh";

const log = logger.getSubLogger({ name: "bot:sender" });

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function isBotBlockedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  const { error_code, description } = error as { error_code?: unknown; description?: unknown };
  return error_code === 403
    && typeof description === "string"
    && description.toLowerCase().includes("bot was blocked by the user");
}

async function handleSendError(userId: number, notification: string, error: unknown): Promise<UserNotificationStatus> {
  if (isBotBlockedError(error)) {
    await setBotBlockedStateByUserId(userId, 1);
    log.info("user blocked bot; notifications disabled", { user_id: userId });
    return "blocked";
  }

  log.error(`failed to send ${notification}`, { user_id: userId, error });
  return "failed";
}

function describeSendError(error: unknown): Record<string, unknown> {
  if (error instanceof GrammyError) {
    return {
      kind: "telegram",
      error_code: error.error_code,
      description: error.description,
      parameters: error.parameters,
      method: error.method,
    };
  }
  if (error instanceof HttpError) {
    const cause = (error.error ?? {}) as { name?: unknown; message?: unknown; code?: unknown; errno?: unknown; syscall?: unknown };
    return {
      kind: "network",
      message: String(cause.message ?? error.message),
      cause_name: cause.name,
      cause_code: cause.code,
      errno: cause.errno,
      syscall: cause.syscall,
    };
  }
  return { kind: "unknown", message: String(error) };
}

function safePhotoUrl(photoUrl: string): string {
  const url = new URL(photoUrl);
  return `${url.origin}${url.pathname}`;
}

async function fetchStreamPreviewFile(photoUrl: string): Promise<InputFile> {
  const response = await fetch(photoUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`stream preview request failed with HTTP ${response.status}`);
  }
  return new InputFile(new Uint8Array(await response.arrayBuffer()), "stream-preview.jpg");
}

async function sendStreamOnlineMessage(
  userId: number,
  platform: "twitch" | "kick",
  text: string,
  keyboard: InlineKeyboard,
  photo?: string | InputFile,
): Promise<{ hasStreamPreview: boolean; messageId?: number }> {
  if (photo) {
    try {
      // Kick rejects cache-busting query params and Telegram caches remote
      // photos by URL, so upload Kick previews as files instead of URLs.
      // A generated placeholder is already an InputFile and uploads directly.
      const upload = typeof photo === "string"
        ? platform === "kick" ? await fetchStreamPreviewFile(photo) : photo
        : photo;
      const sent = await bot.api.sendPhoto(userId, upload, {
        caption: text,
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
      return { hasStreamPreview: true, messageId: sent.message_id };
    } catch (err) {
      if (isBotBlockedError(err)) throw err;
      log.error("failed to send stream preview photo, falling back to text message", {
        user_id: userId,
        platform,
        photo: typeof photo === "string" ? safePhotoUrl(photo) : "generated-placeholder",
        error: describeSendError(err),
      });
    }
  }

  await bot.api.sendMessage(userId, text, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: keyboard,
  });
  return { hasStreamPreview: false };
}

export async function notifyAdminsAndExit(stepName: string, error: unknown): Promise<never> {
  const errorMessage = error instanceof Error ? error.message : String(error);
  log.error(`Startup failed at step: ${stepName}`, { error: errorMessage });

  try {
    const admins = await getAdmins();
    const message = `🚨 <b>Startup Failed</b>\n\nStep: <code>${stepName}</code>\nError: <code>${errorMessage}</code>\n\nBot is shutting down.`;
    for (const admin of admins) {
      try {
        await bot.api.sendMessage(admin.user_id, message, { parse_mode: "HTML" });
      } catch (sendErr) {
        log.error(`Failed to notify admin ${admin.user_id}`, { error: sendErr });
      }
    }
  } catch (dbErr) {
    log.error("Failed to fetch admins for notification", { error: dbErr });
  }

  process.exit(1);
}

export async function sendTwitchStreamOnlineNotificationToUsers(
  channelId: number,
  channelName: string,
  data: { title?: string; game_name?: string } | null,
  streamId: string,
) {
  const followers = await getChannelFollowersByChannelIdAndPlatform(channelId, "twitch");
  const recipients: { userId: number; settings: UserSettings }[] = [];

  for (const follower of followers) {
    const settings = await getSettingsStateByUserId(follower.user_id!);
    if (settings?.online_notification === 1 && settings.is_bot_blocked === 0) {
      recipients.push({ userId: follower.user_id!, settings });
    }
  }

  log.info("sending stream online notifications", {
    platform: "twitch",
    event: "stream_online",
    channel_id: channelId,
    channel_name: channelName,
    recipients: recipients.length,
    preview_recipients: recipients.filter(({ settings }) => settings.link_preview === 1).length,
    plain_recipients: recipients.filter(({ settings }) => settings.link_preview !== 1).length,
  });

  const sendNotification = async (
    userId: number,
    settings: UserSettings,
    previewUrl?: string,
  ): Promise<void> => {
    const locale = (settings.language as Locale) || "ru";
    const streamUrl = `https://twitch.tv/${channelName}`;
    const text = t("notifications.stream_online", locale)
      .replace("{name}", escapeHtml(channelName))
      .replace("{url}", streamUrl)
      .replace("{title}", escapeHtml(data?.title ?? ""))
      .replace("{game}", escapeHtml(data?.game_name ?? ""));
    const keyboard = new InlineKeyboard().url(t("platform.twitch", locale), streamUrl);

    try {
      // Generate the URL immediately before sending so every Telegram request
      // has a fresh cache-busting timestamp.
      const { hasStreamPreview } = await sendStreamOnlineMessage(
        userId,
        "twitch",
        text,
        keyboard,
        previewUrl ? getStreamPreviewUrl(previewUrl) : undefined,
      );
      log.info("notification sent", {
        platform: "twitch",
        event: "stream_online",
        channel_id: channelId,
        channel_name: channelName,
        user_id: userId,
        has_stream_preview: hasStreamPreview,
      });
      await recordUserNotification({ userId, platform: "twitch", channelId, event: "stream_online", status: "sent" });
    } catch (err) {
      const status = await handleSendError(userId, "twitch online notification", err);
      await recordUserNotification({ userId, platform: "twitch", channelId, event: "stream_online", status });
    }
  };

  const previewRecipients = recipients.filter(({ settings }) => settings.link_preview === 1);
  const plainRecipients = recipients.filter(({ settings }) => settings.link_preview !== 1);

  await Promise.all([
    (async () => {
      for (const recipient of plainRecipients) {
        await sendNotification(recipient.userId, recipient.settings);
      }
    })(),
    (async () => {
      if (previewRecipients.length === 0) return;
      const previewUrl = await waitForStreamPreview(channelId, streamId);
      for (const recipient of previewRecipients) {
        await sendNotification(recipient.userId, recipient.settings, previewUrl ?? undefined);
      }
    })(),
  ]);

  await insertStreamLog(channelId, "twitch", "online");
}

export async function sendTwitchStreamOfflineNotificationToUsers(channel_id: number, channel_name: string, summary?: StreamSummary) {
    const followers = await getChannelFollowersByChannelIdAndPlatform(channel_id, "twitch");
    log.info("sending stream offline notifications", {
      platform: "twitch",
      event: "stream_offline",
      channel_id: channel_id,
      channel_name: channel_name,
      followers: followers.length,
    });
    for (const follower of followers) {
      const userSettings = await getSettingsStateByUserId(follower.user_id!);
      if (userSettings?.offline_notification === 1 && userSettings.is_bot_blocked === 0) {
        const locale = (userSettings?.language as Locale) || "ru";
        // Без summary (стрим не был учтён) — всегда короткое сообщение,
        // чтобы не отправлять заглушки "Длительность: —"
        const text = summary && userSettings?.stream_metadata === 1
          ? t("notifications.stream_offline", locale)
            .replace("{name}", escapeHtml(channel_name))
            .replace("{url}", `https://twitch.tv/${channel_name}`)
            .replace("{duration}", formatDuration(summary.durationMs, locale))
            .replace("{categories}", formatCategoryHistory(summary, locale))
          : t("notifications.stream_offline_simple", locale)
            .replace("{name}", escapeHtml(channel_name))
            .replace("{url}", `https://twitch.tv/${channel_name}`);
        try {
          await bot.api.sendMessage(
            follower.user_id!,
            text,
            {
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true }
            },
          );
          log.info("notification sent", {
            platform: "twitch",
            event: "stream_offline",
            channel_id: channel_id,
            channel_name: channel_name,
            user_id: follower.user_id,
          });
          await recordUserNotification({ userId: follower.user_id!, platform: "twitch", channelId: channel_id, event: "stream_offline", status: "sent" });
        } catch (err) {
          const status = await handleSendError(follower.user_id!, "twitch offline notification", err);
          await recordUserNotification({ userId: follower.user_id!, platform: "twitch", channelId: channel_id, event: "stream_offline", status });
        }
      }
    }
    await insertStreamLog(channel_id, "twitch", "offline")
}

function formatCategoryHistory(summary: StreamSummary, locale: Locale): string {
  return summary.categories.map((category) => {
    const end = category.ended_at ? new Date(category.ended_at).getTime() : Date.now();
    const duration = formatDuration(end - new Date(category.started_at).getTime(), locale);
    return `• ${escapeHtml(category.category_name)} (${duration})`;
  }).join("\n");
}

async function sendStreamUpdateNotification(
  platform: "twitch" | "kick",
  channelId: number,
  channelName: string,
  notificationKey: "notifications.stream_title_changed" | "notifications.stream_category_changed",
  settingsKey: "title_change_notification" | "category_change_notification",
  event: "stream_title_changed" | "stream_category_changed",
  value: string,
): Promise<void> {
  const followers = await getChannelFollowersByChannelIdAndPlatform(channelId, platform);
  log.info("sending stream update notifications", {
    platform,
    event,
    channel_id: channelId,
    channel_name: channelName,
    followers: followers.length,
  });
  for (const follower of followers) {
    const settings = await getSettingsStateByUserId(follower.user_id!);
    if (!settings || settings.is_bot_blocked !== 0) continue;
    if (settings[settingsKey] !== 1) continue;
    const locale = (settings.language as Locale) || "ru";
    const text = t(notificationKey, locale)
      .replace("{name}", escapeHtml(channelName))
      .replace("{url}", `https://${platform === "twitch" ? "twitch.tv" : "kick.com"}/${channelName}`)
      .replace("{value}", escapeHtml(value));
    try {
      await bot.api.sendMessage(follower.user_id!, text, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
      log.info("notification sent", {
        platform,
        event,
        channel_id: channelId,
        channel_name: channelName,
        user_id: follower.user_id,
      });
      await recordUserNotification({ userId: follower.user_id!, platform, channelId, event, status: "sent" });
    } catch (err) {
      const status = await handleSendError(follower.user_id!, `${platform} stream update notification`, err);
      await recordUserNotification({ userId: follower.user_id!, platform, channelId, event, status });
    }
  }
}

export function sendTwitchStreamTitleChangedNotificationToUsers(channelId: number, channelName: string, title: string): Promise<void> {
  return sendStreamUpdateNotification("twitch", channelId, channelName, "notifications.stream_title_changed", "title_change_notification", "stream_title_changed", title);
}

export function sendTwitchStreamCategoryChangedNotificationToUsers(channelId: number, channelName: string, category: string): Promise<void> {
  return sendStreamUpdateNotification("twitch", channelId, channelName, "notifications.stream_category_changed", "category_change_notification", "stream_category_changed", category);
}

export function sendKickStreamTitleChangedNotificationToUsers(channelId: number, channelName: string, title: string): Promise<void> {
  return sendStreamUpdateNotification("kick", channelId, channelName, "notifications.stream_title_changed", "title_change_notification", "stream_title_changed", title);
}

export function sendKickStreamCategoryChangedNotificationToUsers(channelId: number, channelName: string, category: string): Promise<void> {
  return sendStreamUpdateNotification("kick", channelId, channelName, "notifications.stream_category_changed", "category_change_notification", "stream_category_changed", category);
}

const kickPreviewRefreshDeps: KickPreviewRefreshDeps = {
  fetchPreviewUrl: fetchAvailableKickStreamPreview,
  downloadPreview: downloadKickPreviewBytes,
  editMessagePhoto: async (message, photoBytes) => {
    await bot.api.editMessageMedia(
      message.userId,
      message.messageId,
      {
        type: "photo",
        media: new InputFile(photoBytes, "stream-preview.jpg"),
        caption: message.caption,
        parse_mode: "HTML",
      },
      { reply_markup: message.keyboard },
    );
  },
  onBotBlocked: async (userId) => {
    await setBotBlockedStateByUserId(userId, 1);
  },
};

export async function sendKickStreamOnlineNotificationToUsers(
  channel_id: number,
  channel_name: string,
  title: string,
  options?: { avatarUrl?: string | null; displayName?: string },
) {
    cancelKickPreviewRefresh(channel_id);
    const placeholderNickname = options?.displayName?.trim() || channel_name;
    const followers = await getChannelFollowersByChannelIdAndPlatform(channel_id, "kick");
    const recipients: { userId: number; settings: UserSettings }[] = [];

    for (const follower of followers) {
      const settings = await getSettingsStateByUserId(follower.user_id!);
      if (settings?.online_notification === 1 && settings.is_bot_blocked === 0) {
        recipients.push({ userId: follower.user_id!, settings });
      }
    }

    log.info("sending stream online notifications", {
      platform: "kick",
      event: "stream_online",
      channel_id: channel_id,
      channel_name: channel_name,
      recipients: recipients.length,
      preview_recipients: recipients.filter(({ settings }) => settings.link_preview === 1).length,
      plain_recipients: recipients.filter(({ settings }) => settings.link_preview !== 1).length,
    });

    const sendNotification = async (
      userId: number,
      settings: UserSettings,
      photo?: string | InputFile,
    ): Promise<KickPlaceholderMessage | null> => {
      const locale = (settings.language as Locale) || "ru";
      const streamUrl = `https://kick.com/${channel_name}`;
      const text = t("notifications.stream_online_kick", locale)
        .replace("{name}", escapeHtml(channel_name))
        .replace("{url}", streamUrl)
        .replace("{title}", escapeHtml(title));
      const keyboard = new InlineKeyboard().url(t("platform.kick", locale), streamUrl);

      try {
        const { hasStreamPreview, messageId } = await sendStreamOnlineMessage(
          userId,
          "kick",
          text,
          keyboard,
          photo,
        );
        log.info("notification sent", {
          platform: "kick",
          event: "stream_online",
          channel_id: channel_id,
          channel_name: channel_name,
          user_id: userId,
          has_stream_preview: hasStreamPreview,
        });
        await recordUserNotification({ userId, platform: "kick", channelId: channel_id, event: "stream_online", status: "sent" });
        if (hasStreamPreview && messageId !== undefined) {
          return { userId, messageId, caption: text, keyboard };
        }
        return null;
      } catch (err) {
        const status = await handleSendError(userId, "kick online notification", err);
        await recordUserNotification({ userId, platform: "kick", channelId: channel_id, event: "stream_online", status });
        return null;
      }
    };

    const previewRecipients = recipients.filter(({ settings }) => settings.link_preview === 1);
    const plainRecipients = recipients.filter(({ settings }) => settings.link_preview !== 1);

    await Promise.all([
      (async () => {
        for (const recipient of plainRecipients) {
          await sendNotification(recipient.userId, recipient.settings);
        }
      })(),
      (async () => {
        if (previewRecipients.length === 0) return;
        const previewUrl = await waitForKickStreamPreview(channel_name);
        let photo: string | InputFile | undefined = previewUrl
          ? getKickStreamPreviewUrl(previewUrl)
          : undefined;
        let usedPlaceholder = false;

        // Kick often lags behind the live event and caches 404s on its CDN for
        // several minutes. Send a generated avatar card after the short wait and
        // schedule a delayed refresh to swap in the real frame once available.
        if (!photo) {
          try {
            const placeholder = await generateKickStreamPlaceholder({
              nickname: placeholderNickname,
              handle: channel_name,
              avatarUrl: options?.avatarUrl,
            });
            photo = new InputFile(placeholder, "kick-stream-placeholder.jpg");
            usedPlaceholder = true;
            log.info("kick stream preview unavailable, sending generated placeholder", {
              channel_id: channel_id,
              channel_name: channel_name,
            });
          } catch (error) {
            log.error("failed to generate kick stream placeholder, sending text only", {
              channel_id: channel_id,
              channel_name: channel_name,
              error,
            });
          }
        }

        const sentPlaceholders: KickPlaceholderMessage[] = [];
        for (const recipient of previewRecipients) {
          const sentMessage = await sendNotification(recipient.userId, recipient.settings, photo);
          if (usedPlaceholder && sentMessage) {
            sentPlaceholders.push(sentMessage);
          }
        }

        if (usedPlaceholder && sentPlaceholders.length > 0) {
          scheduleKickPreviewRefresh(channel_id, channel_name, sentPlaceholders, kickPreviewRefreshDeps);
        }
      })(),
    ]);

    await insertStreamLog(channel_id, "kick", "online")
}

export async function sendKickStreamfflineNotificationToUsers(channel_id: number, channel_name: string, durationMs?: number) {
    cancelKickPreviewRefresh(channel_id);
    const followers = await getChannelFollowersByChannelIdAndPlatform(channel_id, "kick");
    log.info("sending stream offline notifications", {
      platform: "kick",
      event: "stream_offline",
      channel_id: channel_id,
      channel_name: channel_name,
      followers: followers.length,
    });
    for (const follower of followers) {
      const userSettings = await getSettingsStateByUserId(follower.user_id!);
      if (userSettings?.offline_notification === 1 && userSettings.is_bot_blocked === 0) {
        const locale = (userSettings?.language as Locale) || "ru";
        // В итоговом уведомлении Kick пока показываем только длительность стрима.
        const text = userSettings?.stream_metadata === 1 && durationMs !== undefined
          ? t("notifications.stream_offline_kick", locale)
            .replace("{name}", escapeHtml(channel_name))
            .replace("{url}", `https://kick.com/${channel_name}`)
            .replace("{duration}", formatDuration(durationMs, locale))
          : t("notifications.stream_offline_simple", locale)
            .replace("{name}", escapeHtml(channel_name))
            .replace("{url}", `https://kick.com/${channel_name}`);
        try {
          await bot.api.sendMessage(
            follower.user_id!,
            text,
            {
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true }
            },
          );
          log.info("notification sent", {
            platform: "kick",
            event: "stream_offline",
            channel_id: channel_id,
            channel_name: channel_name,
            user_id: follower.user_id,
          });
          await recordUserNotification({ userId: follower.user_id!, platform: "kick", channelId: channel_id, event: "stream_offline", status: "sent" });
        } catch (err) {
          const status = await handleSendError(follower.user_id!, "kick offline notification", err);
          await recordUserNotification({ userId: follower.user_id!, platform: "kick", channelId: channel_id, event: "stream_offline", status });
        }
      }
    }
    await insertStreamLog(channel_id, "kick", "offline")
}

export async function sendBroadcastMessage(
  messageText: string | undefined,
  photo: string | InputFile | undefined,
): Promise<{ sent: number; failed: number }> {
  const users = await getUsersForNotifications();
  log.info("broadcast started", { total_users: users.length, has_photo: !!photo });
  let sent = 0;
  let failed = 0;
  for (const user of users) {
    try {
      if (photo) {
        await bot.api.sendPhoto(
          user.user_id,
          photo,
          { caption: messageText || undefined },
        );
      } else if (messageText) {
        await bot.api.sendMessage(
          user.user_id,
          messageText,
        );
      }
      sent++;
      await recordUserNotification({ userId: user.user_id, event: "broadcast", status: "sent" });
    } catch (err) {
      failed++;
      const status = await handleSendError(user.user_id, "broadcast", err);
      await recordUserNotification({ userId: user.user_id, event: "broadcast", status });
    }
  }
  log.info("broadcast finished", { sent, failed, total: users.length });
  return { sent, failed };
}
