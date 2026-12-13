import { beforeEach, expect, mock, test } from "bun:test";

const startedAt = "2026-10-18T10:00:00.000Z";
const titleChanged = mock(async (..._args: unknown[]) => {});
const categoryChanged = mock(async (..._args: unknown[]) => {});
const online = mock(async (..._args: unknown[]) => {});
const offline = mock(async (..._args: unknown[]) => {});
const lookup = mock(async (..._args: unknown[]): Promise<object | undefined> => ({}));
const update = mock(async (..._args: unknown[]) => ({ titleChanged: false, categoryChanged: false, hadActiveSession: true }));
const start = mock(async (..._args: unknown[]) => false);
const finish = mock(async (..._args: unknown[]) => ({ outcome: "no_session" }));
const liveChannel = () => ({
  data: [{ stream: { is_live: true, start_time: startedAt }, category: { name: "Games" } }],
});
const getChannel = mock(async (..._args: unknown[]) => liveChannel());

mock.module("../bot/bot_sender", () => ({
  sendKickStreamTitleChangedNotificationToUsers: titleChanged,
  sendKickStreamCategoryChangedNotificationToUsers: categoryChanged,
  sendKickStreamOnlineNotificationToUsers: online,
  sendKickStreamfflineNotificationToUsers: offline,
}));
mock.module("../database/db", () => ({
  getChannelByChannelIdAndPlatform: lookup,
  updateKickStream: update,
  startKickStream: start,
  finishKickStream: finish,
}));
mock.module("../kickAPI/users", () => ({
  getKickChannelByUsername: getChannel,
  getKickUsersByIds: mock(async () => []),
}));
mock.module("../logger", () => ({ default: { getSubLogger: () => ({ info() {}, warn() {}, error() {} }) } }));

const { handleKickEvent } = await import("./kick");

function metadata(): Record<string, unknown> {
  return {
    broadcaster: { user_id: 123, channel_slug: "streamer" },
    metadata: {
      title: "New title",
      language: "en",
      has_mature_content: false,
      category: { id: 1, name: "Games", thumbnail: "" },
    },
  };
}

function status(isLive: boolean): Record<string, unknown> {
  return {
    broadcaster: {
      user_id: 123,
      channel_slug: "streamer",
      username: "Streamer",
      profile_picture: "https://files.kick.test/avatar.webp",
    },
    is_live: isLive,
    title: "Initial title",
    started_at: startedAt,
    ended_at: null,
  };
}

beforeEach(() => {
  for (const fn of [titleChanged, categoryChanged, online, offline, lookup, update, start, finish, getChannel]) fn.mockClear();
  lookup.mockImplementation(async () => ({}));
  update.mockImplementation(async () => ({ titleChanged: false, categoryChanged: false, hadActiveSession: true }));
  getChannel.mockImplementation(async () => liveChannel());
  start.mockImplementation(async () => false);
});

test("sends title and category changes for a metadata event", async () => {
  update.mockResolvedValue({ titleChanged: true, categoryChanged: true, hadActiveSession: true });
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(update).toHaveBeenCalledWith(123, "New title", "Games", startedAt);
  expect(titleChanged).toHaveBeenCalledWith(123, "streamer", "New title");
  expect(categoryChanged).toHaveBeenCalledWith(123, "streamer", "Games");
  expect(online).not.toHaveBeenCalled();
});

test("does not send for unchanged title/category (including language-only updates)", async () => {
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(titleChanged).not.toHaveBeenCalled();
  expect(categoryChanged).not.toHaveBeenCalled();
});

test("sends only the changed field", async () => {
  update.mockResolvedValue({ titleChanged: true, categoryChanged: false, hadActiveSession: true });
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(titleChanged).toHaveBeenCalledTimes(1);
  expect(categoryChanged).not.toHaveBeenCalled();
});

test("backfills missing session silently", async () => {
  update.mockResolvedValue({ titleChanged: false, categoryChanged: false, hadActiveSession: false });
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(start).toHaveBeenCalledWith(123, "New title", startedAt, "Games");
  expect(titleChanged).not.toHaveBeenCalled();
  expect(categoryChanged).not.toHaveBeenCalled();
  expect(online).not.toHaveBeenCalled();
});

test("does not notify for offline metadata updates", async () => {
  getChannel.mockResolvedValue({ data: [{ stream: { is_live: false, start_time: startedAt }, category: { name: "Games" } }] });
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(update).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(offline).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

test("skips unknown channels", async () => {
  lookup.mockResolvedValue(undefined);
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(getChannel).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

test("propagates channel lookup failure so JetStream can redeliver", async () => {
  getChannel.mockResolvedValueOnce({ data: [] });
  await expect(handleKickEvent("livestream.metadata.updated", metadata() as any)).rejects.toThrow("Could not fetch Kick channel");
  await handleKickEvent("livestream.metadata.updated", metadata() as any);
  expect(update).toHaveBeenCalledTimes(1);
});

test("stores category baseline on stream start and sends online only for a new session", async () => {
  start.mockResolvedValue(true);
  await handleKickEvent("livestream.status.updated", status(true) as any);
  expect(start).toHaveBeenCalledWith(123, "Initial title", startedAt, "Games");
  expect(online).toHaveBeenCalledWith(123, "streamer", "Initial title", {
    avatarUrl: "https://files.kick.test/avatar.webp",
    displayName: "Streamer",
  });
});
