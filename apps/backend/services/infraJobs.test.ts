import { describe, expect, mock, test } from "bun:test";
import type { InfraJobSnapshot } from "./infraJobs";

mock.module("../database/db", () => ({
  getChannelFollowersByChannelIdAndPlatform: async () => [],
  getChannelsWithFollowersByPlatform: async () => [],
}));
mock.module("../provider_subscriptions", () => ({
  addKickSubscriptionDetailed: async () => ({ status: 202 }),
  addTwitchSubscriptionDetailed: async () => ({ status: 202 }),
  deleteKickSubscriptionDetailed: async () => ({ status: 204 }),
  deleteTwitchSubscriptionDetailed: async () => ({ status: 204 }),
  ensureTwitchShardDisabledDetailed: async () => ({ status: 202 }),
  getEventSubList: async () => [],
  getKickSubscriptions: async () => [],
}));
mock.module("../logger", () => ({
  default: { getSubLogger: () => ({ info() {}, warn() {}, error() {} }) },
}));

const { createInfraJobManager } = await import("./infraJobs");

async function waitForJob(
  getJob: (id: string) => InfraJobSnapshot | null,
  id: string,
): Promise<InfraJobSnapshot> {
  for (let i = 0; i < 200; i++) {
    const job = getJob(id);
    if (job && job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("Timed out waiting for infra job");
}

function makeSub(id: string, type: string, broadcasterId: string): TwitchEventSubSubscription {
  return {
    id,
    status: "enabled",
    type,
    version: "1",
    condition: { broadcaster_user_id: broadcasterId },
    created_at: "2026-01-01T00:00:00Z",
    transport: { method: "conduit", conduit_id: "c1" },
    cost: 0,
  };
}

describe("infraJobs", () => {
  test("tracks Twitch reload phases, rate limits with retry, and per-item errors", async () => {
    let listCalls = 0;
    let rateLimitedOnce = false;
    let sawActiveRateLimit = false;
    let managerRef: ReturnType<typeof createInfraJobManager>;
    let jobId = "";

    const manager = createInfraJobManager({
      resubscribeDelayMs: 0,
      maxRateLimitRetries: 3,
      twitchTransport: () => "conduit",
      sleep: async () => {
        const snap = managerRef.getJob(jobId);
        if (snap?.activeRateLimit) {
          sawActiveRateLimit = true;
          expect(snap.activeRateLimit.status).toBe(429);
          expect(snap.activeRateLimit.attempt).toBe(1);
          expect(snap.activeRateLimit.maxAttempts).toBe(3);
          expect(snap.activeRateLimit.item).toBe("streamer1");
        }
      },
      getEventSubList: async () => {
        listCalls++;
        if (listCalls === 1) {
          return [makeSub("s1", "stream.online", "101"), makeSub("s2", "stream.offline", "102")];
        }
        return [
          makeSub("n1", "stream.online", "101"),
          makeSub("n2", "stream.offline", "101"),
          makeSub("n3", "channel.update", "101"),
        ];
      },
      getChannelsWithFollowers: async () => [
        { channel_id: 101, channel_name: "streamer1" },
        { channel_id: 102, channel_name: "streamer2" },
      ],
      deleteTwitchSub: async () => ({ status: 204 }),
      addTwitchSub: async (type, channelId) => {
        if (type === "stream.online" && channelId === 101 && !rateLimitedOnce) {
          rateLimitedOnce = true;
          return { status: 429, error: "Too Many Requests", retryAfterMs: 5_000 };
        }
        if (type === "channel.update" && channelId === 102) {
          return { status: 400, error: "invalid condition" };
        }
        return { status: 202 };
      },
      ensureShardDisabled: async () => ({ status: 202 }),
    });
    managerRef = manager;

    const initial = manager.startJob("eventsub", "reload", 42);
    jobId = initial.id;
    expect(initial.status).toBe("running");

    const done = await waitForJob(manager.getJob, initial.id);
    expect(done.status).toBe("completed");
    expect(sawActiveRateLimit).toBe(true);
    expect(done.activeRateLimit).toBeNull();
    expect(done.result).toEqual({ before: 2, after: 3 });
    expect(done.rateLimitCount).toBe(1);
    expect(done.errorCount).toBe(1);
    expect(done.phases.map((p) => p.phase)).toEqual([
      "deleting",
      "subscribing_online",
      "subscribing_offline",
      "subscribing_updates",
      "subscribing_shard",
    ]);
    expect(done.issues).toHaveLength(2);
    expect(done.issues[0]).toMatchObject({
      kind: "rate_limit",
      phase: "subscribing_online",
      item: "streamer1",
      status: 429,
      message: "Too Many Requests",
    });
    expect(done.issues[1]).toMatchObject({
      kind: "error",
      phase: "subscribing_updates",
      item: "streamer2",
      status: 400,
      message: "invalid condition",
    });
  });

  test("records error after exhausting rate limit retries and continues", async () => {
    const manager = createInfraJobManager({
      resubscribeDelayMs: 0,
      maxRateLimitRetries: 2,
      sleep: async () => {},
      getKickSubs: async () => [],
      getChannelsWithFollowers: async () => [{ channel_id: 77, channel_name: "kick_ch" }],
      deleteKickSub: async () => ({ status: 204 }),
      addKickSub: async () => ({ status: 429, error: "Slow down", retryAfterMs: 1_000 }),
    });

    const initial = manager.startJob("webhook", "reload", 1);
    const done = await waitForJob(manager.getJob, initial.id);

    expect(done.status).toBe("completed");
    expect(done.rateLimitCount).toBe(2);
    expect(done.errorCount).toBe(1);
    expect(done.issues.filter((i) => i.kind === "rate_limit")).toHaveLength(2);
    expect(done.issues.filter((i) => i.kind === "error")).toHaveLength(1);
    expect(done.issues[done.issues.length - 1]?.message).toContain("after 2 attempts");
  });

  test("marks job as failed when listing subscriptions throws", async () => {
    const manager = createInfraJobManager({
      getEventSubList: async () => {
        throw new Error("Twitch gRPC unavailable");
      },
    });

    const initial = manager.startJob("eventsub", "reload", 1);
    const done = await waitForJob(manager.getJob, initial.id);

    expect(done.status).toBe("failed");
    expect(done.fatalError).toBe("Twitch gRPC unavailable");
    expect(done.result).toBeNull();
  });
});
