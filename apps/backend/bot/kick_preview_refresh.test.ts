import { afterEach, expect, mock, test } from "bun:test";
import { InlineKeyboard } from "grammy";
import {
  cancelKickPreviewRefresh,
  refreshKickPreviewMessages,
  scheduleKickPreviewRefresh,
  type KickPlaceholderMessage,
  type KickPreviewRefreshResult,
} from "./kick_preview_refresh";

const CHANNEL_ID = 4242;
const PHOTO_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

function sampleMessages(): KickPlaceholderMessage[] {
  const keyboard = new InlineKeyboard().url("Kick", "https://kick.com/streamer");
  return [
    { userId: 101, messageId: 1001, caption: "Live!", keyboard },
    { userId: 202, messageId: 2002, caption: "Live!", keyboard },
  ];
}

afterEach(() => {
  cancelKickPreviewRefresh(CHANNEL_ID);
});

test("updates placeholder messages when Kick preview becomes available", async () => {
  const edited: number[] = [];
  const download = mock(async () => PHOTO_BYTES);

  const result = await refreshKickPreviewMessages(CHANNEL_ID, "streamer", sampleMessages(), {
    fetchPreviewUrl: async () => "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=720",
    downloadPreview: download,
    editMessagePhoto: async (message, bytes) => {
      expect(bytes).toEqual(PHOTO_BYTES);
      edited.push(message.messageId);
    },
    onBotBlocked: async () => {},
  });

  expect(result).toEqual({ updated: 2, failed: 0, skipped: false });
  expect(edited).toEqual([1001, 2002]);
  expect(download).toHaveBeenCalledTimes(1);
});

test("leaves placeholders untouched when Kick still has no preview", async () => {
  const edit = mock(async () => {});

  const result = await refreshKickPreviewMessages(CHANNEL_ID, "streamer", sampleMessages(), {
    fetchPreviewUrl: async () => null,
    downloadPreview: async () => PHOTO_BYTES,
    editMessagePhoto: edit,
    onBotBlocked: async () => {},
  });

  expect(result).toEqual({ updated: 0, failed: 0, skipped: true });
  expect(edit).not.toHaveBeenCalled();
});

test("continues updating remaining recipients if one edit fails", async () => {
  const edited: number[] = [];
  const blocked: number[] = [];

  const result = await refreshKickPreviewMessages(CHANNEL_ID, "streamer", sampleMessages(), {
    fetchPreviewUrl: async () => "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=720",
    downloadPreview: async () => PHOTO_BYTES,
    editMessagePhoto: async (message) => {
      if (message.userId === 101) {
        throw { error_code: 403, description: "Forbidden: bot was blocked by the user" };
      }
      edited.push(message.messageId);
    },
    onBotBlocked: async (userId) => {
      blocked.push(userId);
    },
  });

  expect(result).toEqual({ updated: 1, failed: 1, skipped: false });
  expect(blocked).toEqual([101]);
  expect(edited).toEqual([2002]);
});

test("schedules delayed refresh and runs it after the configured delay", async () => {
  const completed = new Promise<KickPreviewRefreshResult>((resolve) => {
    scheduleKickPreviewRefresh(
      CHANNEL_ID,
      "streamer",
      sampleMessages(),
      {
        fetchPreviewUrl: async () => "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=720",
        downloadPreview: async () => PHOTO_BYTES,
        editMessagePhoto: async () => {},
        onBotBlocked: async () => {},
      },
      {
        delayMs: 15,
        onComplete: resolve,
      },
    );
  });

  await expect(completed).resolves.toEqual({ updated: 2, failed: 0, skipped: false });
});

test("cancels pending refresh when stream goes offline", async () => {
  const fetchPreview = mock(async () => "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=720");

  scheduleKickPreviewRefresh(
    CHANNEL_ID,
    "streamer",
    sampleMessages(),
    {
      fetchPreviewUrl: fetchPreview,
      downloadPreview: async () => PHOTO_BYTES,
      editMessagePhoto: async () => {},
      onBotBlocked: async () => {},
    },
    { delayMs: 25 },
  );

  expect(cancelKickPreviewRefresh(CHANNEL_ID)).toBe(true);
  await Bun.sleep(45);
  expect(fetchPreview).not.toHaveBeenCalled();
});
