import {
  Counter,
  Gauge,
  Histogram,
  createServiceMetrics,
} from "@twn/shared";

const service = createServiceMetrics("twitch-eventsub");

export const metricsRegistry = service.registry;
export const metricsResponse = service.response;

export const twitchWsConnectedGauge = new Gauge({
  name: "twn_twitch_ws_connected",
  help: "Whether the Twitch EventSub conduit WebSocket is currently connected and bound (1=yes, 0=no)",
  registers: [metricsRegistry],
});

export const twitchWsLastMessageTimestampGauge = new Gauge({
  name: "twn_twitch_ws_last_message_timestamp_seconds",
  help: "Unix timestamp in seconds of the last message received on the Twitch EventSub WebSocket",
  registers: [metricsRegistry],
});

export const twitchWsReconnectsTotal = new Counter({
  name: "twn_twitch_ws_reconnects_total",
  help: "Total Twitch EventSub WebSocket reconnect attempts by reason and outcome",
  labelNames: ["reason", "status"] as const,
  registers: [metricsRegistry],
});

export const twitchEventsReceivedTotal = new Counter({
  name: "twn_twitch_events_received_total",
  help: "Total Twitch EventSub events received by transport, type, and result",
  labelNames: ["transport", "type", "result"] as const,
  registers: [metricsRegistry],
});

export const grpcRequestsTotal = new Counter({
  name: "twn_grpc_requests_total",
  help: "Total gRPC requests handled by twitch-eventsub",
  labelNames: ["method", "status"] as const,
  registers: [metricsRegistry],
});

export const grpcRequestDurationSeconds = new Histogram({
  name: "twn_grpc_request_duration_seconds",
  help: "Duration of gRPC requests handled by twitch-eventsub in seconds",
  labelNames: ["method"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15],
  registers: [metricsRegistry],
});
