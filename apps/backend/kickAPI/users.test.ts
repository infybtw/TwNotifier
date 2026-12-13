import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("../config", () => ({
  KICK_API: "https://api.kick.test",
  KICK_APP_TOKEN: "test-token",
}));
const refreshTokenMock = mock(async () => {});
mock.module("./auth", () => ({ getKickAppToken: refreshTokenMock }));
mock.module("../logger", () => ({
  default: { getSubLogger: () => ({ info() {}, warn() {}, error() {} }) },
}));

// Bun caches modules for the whole test run and events/kick.test.ts mocks
// "./users", so import a fresh instance to exercise the real implementation.
const users = (await import("./users" + "?test")) as typeof import("./users");
const {
  fetchAvailableKickStreamPreview,
  getKickStreamPreviewUrl,
  getKickUsersByIds,
  waitForKickStreamPreview,
} = users;

const THUMBNAIL = "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=720";
const THUMBNAIL_1080 = "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=1080";
const originalFetch = globalThis.fetch;

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
  refreshTokenMock.mockClear();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

test("leaves the Kick thumbnail URL untouched", () => {
  // Kick answers 400 to any query param besides its own, so no cache-busting.
  expect(getKickStreamPreviewUrl(THUMBNAIL)).toBe(THUMBNAIL);
});

test("returns the thumbnail once Kick serves it", async () => {
  const calls: string[] = [];
  mockFetch((url, init) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.startsWith("https://api.kick.test/public/v1/channels")) {
      return Response.json({ data: [{ stream: { is_live: true, thumbnail: THUMBNAIL } }] });
    }
    return new Response(null, { status: 200 });
  });

  await expect(
    waitForKickStreamPreview("streamer", { initialDelayMs: 0, retryMs: 5, maxWaitMs: 50 }),
  ).resolves.toBe(THUMBNAIL);
  expect(calls).toEqual([
    "GET https://api.kick.test/public/v1/channels?slug=streamer",
    `HEAD ${THUMBNAIL}`,
  ]);
});

test("rotates to another valid height when ?height=720 returns 404", async () => {
  const headCalls: string[] = [];
  mockFetch((url, init) => {
    if (url.startsWith("https://api.kick.test/public/v1/channels")) {
      return Response.json({ data: [{ stream: { is_live: true, thumbnail: THUMBNAIL } }] });
    }
    headCalls.push(url);
    if (url === THUMBNAIL) return new Response(null, { status: 404 });
    return new Response(null, { status: 200 });
  });

  await expect(
    waitForKickStreamPreview("streamer", { initialDelayMs: 0, retryMs: 5, maxWaitMs: 100 }),
  ).resolves.toBe(THUMBNAIL_1080);
  expect(headCalls).toEqual([THUMBNAIL, THUMBNAIL_1080]);
});

test("waits when Kick REST API briefly lags with is_live=false", async () => {
  let channelCalls = 0;
  mockFetch((url) => {
    if (url.startsWith("https://api.kick.test/public/v1/channels")) {
      channelCalls += 1;
      if (channelCalls === 1) {
        return Response.json({ data: [{ stream: { is_live: false } }] });
      }
      return Response.json({ data: [{ stream: { is_live: true, thumbnail: THUMBNAIL } }] });
    }
    return new Response(null, { status: 200 });
  });

  await expect(
    waitForKickStreamPreview("streamer", { initialDelayMs: 0, retryMs: 5, maxWaitMs: 100 }),
  ).resolves.toBe(THUMBNAIL);
  expect(channelCalls).toBe(2);
});

test("returns null early when a live stream ends before a preview is available", async () => {
  let channelCalls = 0;
  mockFetch((url) => {
    if (url.startsWith("https://api.kick.test/public/v1/channels")) {
      channelCalls += 1;
      if (channelCalls === 1) {
        return Response.json({ data: [{ stream: { is_live: true, thumbnail: THUMBNAIL } }] });
      }
      return Response.json({ data: [{ stream: { is_live: false } }] });
    }
    return new Response(null, { status: 404 });
  });

  await expect(
    waitForKickStreamPreview("streamer", { initialDelayMs: 0, retryMs: 5, maxWaitMs: 5_000 }),
  ).resolves.toBeNull();
  expect(channelCalls).toBe(2);
});

test("fetchAvailableKickStreamPreview falls back to another valid height on 404", async () => {
  const headCalls: string[] = [];
  mockFetch((url) => {
    if (url.startsWith("https://api.kick.test/public/v1/channels")) {
      return Response.json({ data: [{ stream: { is_live: true, thumbnail: THUMBNAIL } }] });
    }
    headCalls.push(url);
    return new Response(null, { status: url === THUMBNAIL_1080 ? 200 : 404 });
  });

  await expect(fetchAvailableKickStreamPreview("streamer")).resolves.toBe(THUMBNAIL_1080);
  expect(headCalls).toEqual([THUMBNAIL, THUMBNAIL_1080]);
});

test("fetchAvailableKickStreamPreview returns null when the stream is offline", async () => {
  mockFetch(() => Response.json({ data: [{ stream: { is_live: false, thumbnail: THUMBNAIL } }] }));

  await expect(fetchAvailableKickStreamPreview("streamer")).resolves.toBeNull();
});

test("getKickUsersByIds deduplicates IDs and chunks requests by 50", async () => {
  const urls: string[] = [];
  mockFetch((url) => {
    urls.push(url);
    const parsed = new URL(url);
    const ids = parsed.searchParams.getAll("id").map(Number);
    return Response.json({
      data: ids.map((id) => ({
        user_id: id,
        name: `user_${id}`,
        profile_picture: `https://files.kick.test/${id}.webp`,
      })),
      message: "OK",
    });
  });

  const input = [...Array.from({ length: 55 }, (_, i) => i + 1), 1, 2];
  const result = await getKickUsersByIds(input, { retryDelayMs: 0 });

  expect(urls).toHaveLength(2);
  expect(new URL(urls[0]!).searchParams.getAll("id")).toHaveLength(50);
  expect(new URL(urls[1]!).searchParams.getAll("id")).toHaveLength(5);
  expect(result).toHaveLength(55);
  expect(result[0]?.profile_picture).toBe("https://files.kick.test/1.webp");
});

test("getKickUsersByIds refreshes token and retries on 401", async () => {
  let calls = 0;
  mockFetch(() => {
    calls += 1;
    if (calls === 1) return new Response(null, { status: 401 });
    return Response.json({
      data: [{ user_id: 42, name: "infybtw", profile_picture: "https://files.kick.test/42.webp" }],
      message: "OK",
    });
  });

  const result = await getKickUsersByIds([42], { retryDelayMs: 0 });

  expect(calls).toBe(2);
  expect(refreshTokenMock).toHaveBeenCalledTimes(1);
  expect(result).toEqual([
    { user_id: 42, name: "infybtw", profile_picture: "https://files.kick.test/42.webp" },
  ]);
});

test("getKickUsersByIds returns empty array on 404 without retrying", async () => {
  let calls = 0;
  mockFetch(() => {
    calls += 1;
    return Response.json({ data: [], message: "not found" }, { status: 404 });
  });

  await expect(getKickUsersByIds([999], { retryDelayMs: 0 })).resolves.toEqual([]);
  expect(calls).toBe(1);
});

test("getKickUsersByIds throws after exhausting retries on server errors", async () => {
  let calls = 0;
  mockFetch(() => {
    calls += 1;
    return new Response("upstream error", { status: 502 });
  });

  await expect(getKickUsersByIds([42], { retryDelayMs: 0 })).rejects.toThrow("HTTP 502");
  expect(calls).toBe(4);
});
