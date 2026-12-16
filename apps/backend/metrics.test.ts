import { describe, expect, test } from "bun:test";
import {
  botUpdatesTotal,
  normalizeHttpRoute,
  notificationsTotal,
  registerDbMetricsCollector,
  renderMetrics,
} from "./metrics";

describe("backend metrics", () => {
  test("normalizeHttpRoute collapses dynamic path segments", () => {
    expect(normalizeHttpRoute("/api/v1/admin/users/12345/notifications")).toBe(
      "/api/v1/admin/users/:id/notifications",
    );
    expect(normalizeHttpRoute("/api/v1/follows/twitch/shroud")).toBe(
      "/api/v1/follows/twitch/:channel",
    );
    expect(normalizeHttpRoute("/api/v1/channels/kick/xqc")).toBe(
      "/api/v1/channels/kick/:channel",
    );
    expect(
      normalizeHttpRoute("/api/v1/jobs/550e8400-e29b-41d4-a716-446655440000"),
    ).toBe("/api/v1/jobs/:uuid");
  });

  test("renders Prometheus metrics including DB gauges and counters", async () => {
    registerDbMetricsCollector(async () => ({
      usersTotal: 42,
      usersBotBlocked: 3,
      channelsByPlatform: { twitch: 10, kick: 5 },
      followsByPlatform: { twitch: 80, kick: 25 },
      activeStreamsByPlatform: { twitch: 2, kick: 1 },
    }));

    botUpdatesTotal.inc({ type: "command" });
    notificationsTotal.inc({ platform: "twitch", event: "stream_online", status: "sent" });

    const { body, contentType } = await renderMetrics();
    expect(contentType).toContain("text/plain");
    expect(body).toContain('service="backend"');
    expect(body).toContain("twn_users_total");
    expect(body).toContain("twn_users_bot_blocked_total");
    expect(body).toContain('twn_channels_tracked{platform="twitch",service="backend"} 10');
    expect(body).toContain('twn_channels_tracked{platform="kick",service="backend"} 5');
    expect(body).toContain('twn_active_streams{platform="twitch",service="backend"} 2');
    expect(body).toContain('twn_notifications_total{platform="twitch",event="stream_online",status="sent",service="backend"}');
    expect(body).toContain('twn_bot_updates_total{type="command",service="backend"}');
  });
});
