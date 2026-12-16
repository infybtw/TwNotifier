import {
  Counter,
  Gauge,
  Histogram,
  createServiceMetrics,
} from "@twn/shared";
import logger from "./logger";

const log = logger.getSubLogger({ name: "metrics" });

const service = createServiceMetrics("backend");

export const metricsRegistry = service.registry;
export const renderMetrics = service.render;
export const metricsResponse = service.response;

export const httpRequestsTotal = new Counter({
  name: "twn_http_requests_total",
  help: "Total HTTP API requests handled by the backend",
  labelNames: ["method", "route", "status"] as const,
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new Histogram({
  name: "twn_http_request_duration_seconds",
  help: "Duration of HTTP API requests in seconds",
  labelNames: ["method", "route", "status"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

export const botUpdatesTotal = new Counter({
  name: "twn_bot_updates_total",
  help: "Total Telegram bot updates processed",
  labelNames: ["type"] as const,
  registers: [metricsRegistry],
});

export const botErrorsTotal = new Counter({
  name: "twn_bot_errors_total",
  help: "Total errors caught while handling Telegram bot updates",
  labelNames: ["kind"] as const,
  registers: [metricsRegistry],
});

export const notificationsTotal = new Counter({
  name: "twn_notifications_total",
  help: "Total user notifications attempted by platform, event, and delivery status",
  labelNames: ["platform", "event", "status"] as const,
  registers: [metricsRegistry],
});

export const natsEventsConsumedTotal = new Counter({
  name: "twn_nats_events_consumed_total",
  help: "Total NATS JetStream events processed by the backend consumer",
  labelNames: ["subject", "status"] as const,
  registers: [metricsRegistry],
});

export const natsEventDurationSeconds = new Histogram({
  name: "twn_nats_event_duration_seconds",
  help: "Duration of processing a NATS JetStream event in seconds",
  labelNames: ["subject"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

export const eventsubReconnectsTotal = new Counter({
  name: "twn_eventsub_reconnects_total",
  help: "Total Twitch EventSub WebSocket reconnect records received by the backend",
  labelNames: ["reason", "status"] as const,
  registers: [metricsRegistry],
});

export interface DbMetricsSnapshot {
  usersTotal: number;
  usersBotBlocked: number;
  channelsByPlatform: Record<"twitch" | "kick", number>;
  followsByPlatform: Record<"twitch" | "kick", number>;
  activeStreamsByPlatform: Record<"twitch" | "kick", number>;
}

const DB_SNAPSHOT_TTL_MS = 15_000;
let snapshotFetcher: (() => Promise<DbMetricsSnapshot>) | null = null;
let cachedSnapshot: { value: DbMetricsSnapshot; expiresAt: number } | null = null;
let inflightSnapshot: Promise<DbMetricsSnapshot | null> | null = null;

async function getCachedSnapshot(): Promise<DbMetricsSnapshot | null> {
  if (!snapshotFetcher) return null;
  const now = Date.now();
  if (cachedSnapshot && now < cachedSnapshot.expiresAt) {
    return cachedSnapshot.value;
  }
  if (!inflightSnapshot) {
    inflightSnapshot = snapshotFetcher()
      .then((value) => {
        cachedSnapshot = { value, expiresAt: Date.now() + DB_SNAPSHOT_TTL_MS };
        return value;
      })
      .catch((error) => {
        log.warn("failed to collect database metrics snapshot", {
          error_message: error instanceof Error ? error.message : String(error),
        });
        return cachedSnapshot?.value ?? null;
      })
      .finally(() => {
        inflightSnapshot = null;
      });
  }
  return inflightSnapshot;
}

export function registerDbMetricsCollector(fetcher: () => Promise<DbMetricsSnapshot>): void {
  snapshotFetcher = fetcher;
  cachedSnapshot = null;
}

export const usersTotalGauge = new Gauge({
  name: "twn_users_total",
  help: "Total registered users in PostgreSQL",
  registers: [metricsRegistry],
  async collect() {
    const snap = await getCachedSnapshot();
    if (snap) this.set(snap.usersTotal);
  },
});

export const usersBotBlockedGauge = new Gauge({
  name: "twn_users_bot_blocked_total",
  help: "Total users who have blocked the Telegram bot",
  registers: [metricsRegistry],
  async collect() {
    const snap = await getCachedSnapshot();
    if (snap) this.set(snap.usersBotBlocked);
  },
});

export const channelsTrackedGauge = new Gauge({
  name: "twn_channels_tracked",
  help: "Number of tracked channels by platform",
  labelNames: ["platform"] as const,
  registers: [metricsRegistry],
  async collect() {
    const snap = await getCachedSnapshot();
    if (!snap) return;
    this.set({ platform: "twitch" }, snap.channelsByPlatform.twitch);
    this.set({ platform: "kick" }, snap.channelsByPlatform.kick);
  },
});

export const followsTotalGauge = new Gauge({
  name: "twn_follows_total",
  help: "Number of user-channel follows by platform",
  labelNames: ["platform"] as const,
  registers: [metricsRegistry],
  async collect() {
    const snap = await getCachedSnapshot();
    if (!snap) return;
    this.set({ platform: "twitch" }, snap.followsByPlatform.twitch);
    this.set({ platform: "kick" }, snap.followsByPlatform.kick);
  },
});

export const activeStreamsGauge = new Gauge({
  name: "twn_active_streams",
  help: "Number of currently live stream sessions by platform",
  labelNames: ["platform"] as const,
  registers: [metricsRegistry],
  async collect() {
    const snap = await getCachedSnapshot();
    if (!snap) return;
    this.set({ platform: "twitch" }, snap.activeStreamsByPlatform.twitch);
    this.set({ platform: "kick" }, snap.activeStreamsByPlatform.kick);
  },
});

/**
 * Collapses high-cardinality path segments (numeric IDs, UUIDs, channel slugs)
 * so Prometheus label cardinality stays bounded.
 */
export function normalizeHttpRoute(pathname: string): string {
  return pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, "/:uuid")
    .replace(/\/\d+(?=\/|$)/g, "/:id")
    .replace(/\/(follows|channels)\/(twitch|kick)\/[^/]+/g, "/$1/$2/:channel");
}
