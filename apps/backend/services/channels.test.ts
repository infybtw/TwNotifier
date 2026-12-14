import { beforeEach, expect, mock, test } from "bun:test";

const getKickChannelByUsername = mock(async (_username: string) => ({ data: [] as unknown[], message: "OK" }));
const getKickUsersByIds = mock(async (_ids: number[]) => [] as Array<{ user_id: number; name: string; profile_picture: string }>);
const getUserByLogin = mock(async (_login: string) => null);
const getUserById = mock(async (_id: number) => null);
const getUsersByIds = mock(async (_ids: number[]) => []);

mock.module("../kickAPI/users", () => ({
  getKickChannelByUsername,
  getKickUsersByIds,
}));
mock.module("../twitchAPI/users", () => ({
  getUserByLogin,
  getUserById,
  getUsersByIds,
}));
mock.module("./online", () => ({
  liveKey: (platform: string, channelId: number) => `${platform}:${channelId}`,
}));
mock.module("../logger", () => ({
  default: { getSubLogger: () => ({ info() {}, warn() {}, error() {} }) },
}));

const {
  getChannelAvatarUrls,
  resolveChannelCandidates,
  verifyChannelById,
} = (await import("./channels" + "?test")) as typeof import("./channels");

beforeEach(() => {
  getKickChannelByUsername.mockReset();
  getKickUsersByIds.mockReset();
  getUserByLogin.mockReset();
  getUserById.mockReset();
  getUsersByIds.mockReset();

  getKickChannelByUsername.mockImplementation(async () => ({ data: [], message: "OK" }));
  getKickUsersByIds.mockImplementation(async () => []);
  getUserByLogin.mockImplementation(async () => null);
  getUserById.mockImplementation(async () => null);
  getUsersByIds.mockImplementation(async () => []);
});

test("getChannelAvatarUrls batches Kick users and uses profile_picture", async () => {
  getKickUsersByIds.mockImplementation(async (ids) => [
    { user_id: ids[0]!, name: "infybtw", profile_picture: "https://files.kick.test/infy.webp" },
    { user_id: ids[1]!, name: "mellstroy", profile_picture: "" },
  ]);

  const result = await getChannelAvatarUrls([
    { platform: "kick", channelId: 101, login: "infybtw" },
    { platform: "kick", channelId: 102, login: "mellstroy" },
  ]);

  expect(getKickUsersByIds).toHaveBeenCalledTimes(1);
  expect(getKickUsersByIds).toHaveBeenCalledWith([101, 102]);
  expect(getKickChannelByUsername).not.toHaveBeenCalled();
  expect(result).toEqual({
    "kick:101": "https://files.kick.test/infy.webp",
    "kick:102": null,
  });

  // Subsequent lookup for the same IDs is served from the in-memory cache.
  const cached = await getChannelAvatarUrls([{ platform: "kick", channelId: 101, login: "infybtw" }]);
  expect(cached).toEqual({ "kick:101": "https://files.kick.test/infy.webp" });
  expect(getKickUsersByIds).toHaveBeenCalledTimes(1);
});

test("getChannelAvatarUrls does not cache transient Kick user lookup failures", async () => {
  getKickUsersByIds.mockImplementationOnce(async () => {
    throw new Error("Kick users request failed with HTTP 502");
  });

  const failed = await getChannelAvatarUrls([{ platform: "kick", channelId: 201, login: "retryme" }]);
  expect(failed).toEqual({ "kick:201": null });

  getKickUsersByIds.mockImplementationOnce(async () => [
    { user_id: 201, name: "retryme", profile_picture: "https://files.kick.test/retryme.webp" },
  ]);

  const recovered = await getChannelAvatarUrls([{ platform: "kick", channelId: 201, login: "retryme" }]);
  expect(recovered).toEqual({ "kick:201": "https://files.kick.test/retryme.webp" });
  expect(getKickUsersByIds).toHaveBeenCalledTimes(2);
});

test("resolveChannelCandidates and verifyChannelById resolve Kick profile_picture instead of banner_picture", async () => {
  getKickChannelByUsername.mockImplementation(async () => ({
    data: [{
      broadcaster_user_id: 301,
      slug: "infybtw",
      banner_picture: "https://files.kick.test/banner.jpeg",
    }],
    message: "OK",
  }));
  getKickUsersByIds.mockImplementation(async () => [
    { user_id: 301, name: "infybtw", profile_picture: "https://files.kick.test/avatar.webp" },
  ]);

  const resolved = await resolveChannelCandidates("https://kick.com/infybtw");
  expect(resolved?.channels).toEqual([{
    platform: "kick",
    channelId: 301,
    login: "infybtw",
    displayName: "infybtw",
    avatarUrl: "https://files.kick.test/avatar.webp",
  }]);

  const verified = await verifyChannelById("kick", 301, "infybtw");
  expect(verified.avatarUrl).toBe("https://files.kick.test/avatar.webp");
  // verifyChannelById reuses the cached avatar from resolveChannelCandidates.
  expect(getKickUsersByIds).toHaveBeenCalledTimes(1);
});
