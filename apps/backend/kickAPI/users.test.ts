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
const { getKickStreamPreviewUrl, waitForKickStreamPreview } = users;

const THUMBNAIL = "https://web.kick.test/api/v1/channels/1/thumbnail.jpeg?height=720";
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

  await expect(waitForKickStreamPreview("streamer")).resolves.toBe(THUMBNAIL);
  expect(calls).toEqual([
    "GET https://api.kick.test/public/v1/channels?slug=streamer",
    `HEAD ${THUMBNAIL}`,
  ]);
});

test("returns null when the stream ends before a preview is available", async () => {
  mockFetch(() => Response.json({ data: [{ stream: { is_live: false } }] }));

  await expect(waitForKickStreamPreview("streamer")).resolves.toBeNull();
});
