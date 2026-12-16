import {
  Counter,
  Histogram,
  createServiceMetrics,
} from "@twn/shared";

const service = createServiceMetrics("kick-eventsub");

export const metricsRegistry = service.registry;
export const metricsResponse = service.response;

export const kickWebhooksReceivedTotal = new Counter({
  name: "twn_kick_webhooks_received_total",
  help: "Total Kick webhook requests processed by event type and result",
  labelNames: ["event_type", "result"] as const,
  registers: [metricsRegistry],
});

export const grpcRequestsTotal = new Counter({
  name: "twn_grpc_requests_total",
  help: "Total gRPC requests handled by kick-eventsub",
  labelNames: ["method", "status"] as const,
  registers: [metricsRegistry],
});

export const grpcRequestDurationSeconds = new Histogram({
  name: "twn_grpc_request_duration_seconds",
  help: "Duration of gRPC requests handled by kick-eventsub in seconds",
  labelNames: ["method"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15],
  registers: [metricsRegistry],
});
