import { GrammyError, HttpError, type InlineKeyboard } from "grammy";
import logger from "../logger";

const log = logger.getSubLogger({ name: "bot:kick-preview-refresh" });

export const KICK_PREVIEW_REFRESH_DELAY_MS = 5 * 60_000;

export interface KickPlaceholderMessage {
  userId: number;
  messageId: number;
  caption: string;
  keyboard: InlineKeyboard;
}

export interface KickPreviewRefreshDeps {
  fetchPreviewUrl: (channelName: string) => Promise<string | null>;
  downloadPreview: (previewUrl: string) => Promise<Uint8Array>;
  editMessagePhoto: (message: KickPlaceholderMessage, photoBytes: Uint8Array) => Promise<void>;
  onBotBlocked: (userId: number) => Promise<void>;
}

export interface KickPreviewRefreshResult {
  updated: number;
  failed: number;
  skipped: boolean;
}

const pendingRefreshes = new Map<number, ReturnType<typeof setTimeout>>();

function isBotBlockedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { error_code, description } = error as { error_code?: unknown; description?: unknown };
  return error_code === 403
    && typeof description === "string"
    && description.toLowerCase().includes("bot was blocked by the user");
}

function describeEditError(error: unknown): Record<string, unknown> {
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
    return { kind: "network", message: error.message };
  }
  return { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
}

export async function downloadKickPreviewBytes(previewUrl: string): Promise<Uint8Array> {
  const response = await fetch(previewUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`stream preview request failed with HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export function cancelKickPreviewRefresh(channelId: number): boolean {
  const existing = pendingRefreshes.get(channelId);
  if (!existing) return false;
  clearTimeout(existing);
  pendingRefreshes.delete(channelId);
  return true;
}

export async function refreshKickPreviewMessages(
  channelId: number,
  channelName: string,
  messages: KickPlaceholderMessage[],
  deps: KickPreviewRefreshDeps,
): Promise<KickPreviewRefreshResult> {

  const previewUrl = await deps.fetchPreviewUrl(channelName);
  if (!previewUrl) {
    log.info("kick stream preview still unavailable after delay, keeping placeholder", {
      channel_id: channelId,
      channel_name: channelName,
      messages: messages.length,
    });
    return { updated: 0, failed: 0, skipped: true };
  }

  let photoBytes: Uint8Array;
  try {
    photoBytes = await deps.downloadPreview(previewUrl);
  } catch (error) {
    log.warn("failed to download kick stream preview for refresh, keeping placeholder", {
      channel_id: channelId,
      channel_name: channelName,
      error: describeEditError(error),
    });
    return { updated: 0, failed: messages.length, skipped: false };
  }

  let updated = 0;
  let failed = 0;

  for (const message of messages) {
    try {
      await deps.editMessagePhoto(message, photoBytes);
      updated += 1;
    } catch (error) {
      failed += 1;
      if (isBotBlockedError(error)) {
        await deps.onBotBlocked(message.userId);
        log.info("user blocked bot during preview refresh; notifications disabled", {
          user_id: message.userId,
          channel_id: channelId,
        });
      } else {
        log.warn("failed to update kick stream preview message, keeping placeholder", {
          user_id: message.userId,
          message_id: message.messageId,
          channel_id: channelId,
          error: describeEditError(error),
        });
      }
    }
  }

  log.info("kick stream preview refresh completed", {
    channel_id: channelId,
    channel_name: channelName,
    updated,
    failed,
  });
  return { updated, failed, skipped: false };
}

export function scheduleKickPreviewRefresh(
  channelId: number,
  channelName: string,
  messages: KickPlaceholderMessage[],
  deps: KickPreviewRefreshDeps,
  options?: {
    delayMs?: number;
    onComplete?: (result: KickPreviewRefreshResult) => void;
  },
): void {
  cancelKickPreviewRefresh(channelId);
  if (messages.length === 0) return;

  const delayMs = options?.delayMs ?? KICK_PREVIEW_REFRESH_DELAY_MS;
  log.info("scheduling delayed kick stream preview refresh", {
    channel_id: channelId,
    channel_name: channelName,
    messages: messages.length,
    delay_ms: delayMs,
  });

  const timer = setTimeout(() => {
    if (pendingRefreshes.get(channelId) === timer) {
      pendingRefreshes.delete(channelId);
    }
    void refreshKickPreviewMessages(channelId, channelName, messages, deps)
      .then((result) => options?.onComplete?.(result))
      .catch((error) => {
        log.error("unexpected error during kick stream preview refresh", {
          channel_id: channelId,
          channel_name: channelName,
          error,
        });
      });
  }, delayMs);

  if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }

  pendingRefreshes.set(channelId, timer);
}
