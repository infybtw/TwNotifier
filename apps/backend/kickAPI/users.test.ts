import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("../config", () => ({
  KICK_API: "https://api.kick.test",
  KICK_APP_TOKEN: "test-token",
}));
mock.module("./auth", () => ({ getKickAppToken: async () => {} }));
mock.module("../logger", () => ({
  default: { getSubLogger: () => ({ info() {}, warn() {}, error() {} }) },
}));

// Bun caches modules for the whole test run and events/kick.test.ts mocks
// "./users", so import a fresh instance to exercise the real implementation.
const users = (await import("./users" + "?test")) as typeof import("./users");
const {
  fetchAvailableKickStreamPreview,
  getKickStreamPreviewUrl,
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
