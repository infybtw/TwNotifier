import { afterEach, expect, mock, test } from "bun:test";

const originalFetch = globalThis.fetch;

mock.module("./config", () => ({
  KICK_APP_TOKEN: "test-token",
  KICK_API: "https://kick.example",
  KICK_OAUTH: "https://oauth.example",
  KICK_CLIENT_ID: "id",
  KICK_CLIENT_SECRET: "secret",
  setKickAppToken: async () => {},
  NATS_URL: "nats://localhost:4222",
  NATS_EVENTS_STREAM: "TWN_EVENTS",
  KICK_HTTP_PORT: 3011,
  KICK_WEBHOOK_PATH: "/webhook/kick",
}));
mock.module("./auth", () => ({ getKickAppToken: async () => {} }));
mock.module("./logger", () => ({ default: { getSubLogger: () => ({ info() {}, warn() {}, error() {} }) } }));

const {
  subscribeToKickChannelOnline,
  ensureKickMetadataSubscriptions,
  reconcileKickSubscriptions,
} = await import("./subscriptions");

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("subscribes to metadata even if the status subscription already exists", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    const { events } = JSON.parse(init!.body as string);
    requests.push(events[0].name);
    return Response.json({ data: [{ error: null }] }, { status: requests.length === 1 ? 409 : 200 });
  }) as unknown as typeof fetch;

  expect(await subscribeToKickChannelOnline(123)).toBe(202);
  expect(requests).toEqual(["livestream.status.updated", "livestream.metadata.updated"]);
});

test("does not treat per-event subscription errors as success", async () => {
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    return init?.method === "POST"
      ? Response.json({ data: [{ error: "Subscription limit exceeded" }] })
      : Response.json({ data: [] });
  }) as unknown as typeof fetch;

  expect(await subscribeToKickChannelOnline(123)).toBe(-1);
});

test("accepts a per-event duplicate error only if the subscription exists", async () => {
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    return init?.method === "POST"
      ? Response.json({ data: [{ error: "Already subscribed" }] })
      : Response.json({ data: [
        { broadcaster_user_id: 123, event: "livestream.status.updated", version: 1 },
        { broadcaster_user_id: 123, event: "livestream.metadata.updated", version: 1 },
      ] });
  }) as unknown as typeof fetch;

  expect(await subscribeToKickChannelOnline(123)).toBe(202);
});

test("metadata reconciliation only upgrades channels that already have status", async () => {
  const requests: object[] = [];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      requests.push(JSON.parse(init.body as string));
      return Response.json({ data: [{ error: null }] });
    }
    return Response.json({ data: [
      { broadcaster_user_id: 123, event: "livestream.status.updated", version: 1 },
      { broadcaster_user_id: 456, event: "livestream.status.updated", version: 1 },
    ] });
  }) as unknown as typeof fetch;

  await ensureKickMetadataSubscriptions([123, 999]);
  expect(requests).toEqual([{
    broadcaster_user_id: 123,
    events: [{ name: "livestream.metadata.updated", version: 1 }],
    method: "webhook",
  }]);
});

test("startup reconciliation creates missing status and metadata subscriptions", async () => {
  const requests: object[] = [];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    if (init?.method === "POST") {
      requests.push(JSON.parse(init.body as string));
      return Response.json({ data: [{ error: null }] });
    }
    return Response.json({ data: [
      { broadcaster_user_id: 456, event: "livestream.status.updated", version: 1 },
      { broadcaster_user_id: 456, event: "livestream.metadata.updated", version: 1 },
      { broadcaster_user_id: 123, event: "livestream.status.updated", version: 1 },
    ] });
  }) as unknown as typeof fetch;

  expect(await reconcileKickSubscriptions([123, 456])).toEqual({ created: 1 });
  expect(requests).toEqual([{
    broadcaster_user_id: 123,
    events: [{ name: "livestream.metadata.updated", version: 1 }],
    method: "webhook",
  }]);
});
