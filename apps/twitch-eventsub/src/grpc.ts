import { grpc } from "@twn/shared";
import {
  TwitchEventSubServiceService,
  type EventSubSubscription as ProtoEventSubSubscription,
  type TwitchEventSubServiceServer,
} from "@twn/shared/gen/twn/twitch/v1/eventsub";
import { TWITCH_EVENT_TRANSPORT, TWITCH_GRPC_PORT } from "./config";
import logger from "./logger";
import { grpcRequestDurationSeconds, grpcRequestsTotal } from "./metrics";
import {
  deleteSubscriptionByIdDetailed,
  ensureEventSubTransport,
  getEventSubList,
  subscribeByTypeDetailed,
  subscribeToShardDisabledDetailed,
} from "./subscriptions";

const log = logger.getSubLogger({ name: "twitch-eventsub:grpc" });

function toProto(subscription: TwitchEventSubSubscription): ProtoEventSubSubscription {
  return {
    id: subscription.id,
    status: subscription.status,
    type: subscription.type,
    version: subscription.version,
    condition: Object.fromEntries(
      Object.entries(subscription.condition).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    createdAt: subscription.created_at,
    cost: subscription.cost,
    transport: {
      method: subscription.transport.method,
      callback: subscription.transport.callback,
      sessionId: subscription.transport.session_id,
      connectedAt: subscription.transport.connected_at,
      disconnectedAt: subscription.transport.disconnected_at,
      conduitId: subscription.transport.conduit_id,
    },
  };
}

function toServiceError(error: unknown): grpc.ServiceError {
  const message = error instanceof Error ? error.message : String(error);
  const serviceError = new Error(message) as grpc.ServiceError;
  serviceError.code = grpc.status.INTERNAL;
  serviceError.details = message;
  serviceError.metadata = new grpc.Metadata();
  return serviceError;
}

function handle<Request, Response>(
  method: string,
  fn: (request: Request) => Promise<Response>,
): grpc.handleUnaryCall<Request, Response> {
  return (call, callback) => {
    const stopTimer = grpcRequestDurationSeconds.startTimer({ method });
    void fn(call.request).then(
      (response) => {
        stopTimer();
        grpcRequestsTotal.inc({ method, status: "ok" });
        callback(null, response);
      },
      (error) => {
        stopTimer();
        grpcRequestsTotal.inc({ method, status: "error" });
        callback(toServiceError(error));
      },
    );
  };
}

const implementation: TwitchEventSubServiceServer = {
  listSubscriptions: handle("listSubscriptions", async () => {
    log.info("subscription list requested by backend");
    const subscriptions = await getEventSubList();
    log.info("subscription list returned to backend", { count: subscriptions.length });
    return { subscriptions: subscriptions.map(toProto) };
  }),

  addSubscription: handle("addSubscription", async (request) => {
    if (!["stream.online", "stream.offline", "channel.update"].includes(request.type)) {
      throw new Error(`Unsupported subscription type: ${request.type}`);
    }
    const channelId = Number(request.channelId);
    log.info("subscription add requested by backend", {
      type: request.type,
      channel_id: channelId,
      channel_name: request.channelName,
      no_retry: request.noRetry,
    });
    const result = await subscribeByTypeDetailed(
      request.type as "stream.online" | "stream.offline" | "channel.update",
      channelId,
      request.channelName,
      { noRetry: request.noRetry },
    );
    log.info("subscription add completed", {
      type: request.type,
      channel_id: channelId,
      channel_name: request.channelName,
      status: result.status,
      error: result.error,
    });
    return {
      status: result.status,
      error: result.error ?? "",
      retryAfterMs: result.retryAfterMs ?? 0,
    };
  }),

  deleteSubscriptions: handle("deleteSubscriptions", async (request) => {
    log.info("subscription delete requested by backend", {
      count: request.ids.length,
      subscription_ids: request.ids,
      no_retry: request.noRetry,
    });
    let deleted = 0;
    let lastStatus = 204;
    let lastError = "";
    let lastRetryAfterMs = 0;
    for (const id of request.ids) {
      const result = await deleteSubscriptionByIdDetailed(id, { noRetry: request.noRetry });
      lastStatus = result.status;
      if (result.status === 204 || result.status === 404) {
        deleted++;
      } else {
        lastError = result.error ?? "";
        lastRetryAfterMs = result.retryAfterMs ?? 0;
        if (request.noRetry) break;
      }
    }
    log.info("subscription delete completed", { count: request.ids.length, deleted, status: lastStatus });
    return {
      deleted,
      status: lastStatus,
      error: lastError,
      retryAfterMs: lastRetryAfterMs,
    };
  }),

  reconcileSubscriptions: handle("reconcileSubscriptions", async (request) => {
    const channels = request.channels
      .map((channel) => ({
        channelId: Number(channel.channelId),
        channelName: channel.channelName,
      }))
      .filter((channel) => Number.isSafeInteger(channel.channelId) && channel.channelId > 0);
    log.info("subscription reconcile requested by backend", { channels: channels.length });
    const result = await ensureEventSubTransport(channels);
    log.info("subscription reconcile completed", { channels: channels.length, ...result });
    return result;
  }),

  ensureShardDisabled: handle("ensureShardDisabled", async (request) => {
    log.info("conduit shard-disabled subscription requested by backend", { no_retry: request.noRetry });
    const result = await subscribeToShardDisabledDetailed(undefined, { noRetry: request.noRetry });
    log.info("conduit shard-disabled subscription completed", { status: result.status, error: result.error });
    return {
      status: result.status,
      error: result.error ?? "",
      retryAfterMs: result.retryAfterMs ?? 0,
    };
  }),

  getStatus: handle("getStatus", async () => {
    log.info("subscription status requested by backend");
    const subscriptions = await getEventSubList();
    const status = {
      total: subscriptions.length,
      online: subscriptions.filter((subscription) => subscription.type === "stream.online").length,
      offline: subscriptions.filter((subscription) => subscription.type === "stream.offline").length,
      transport: TWITCH_EVENT_TRANSPORT || "websocket",
    };
    log.info("subscription status returned to backend", status);
    return status;
  }),

};

export function startGrpcServer(): void {
  const server = new grpc.Server();
  server.addService(TwitchEventSubServiceService, implementation);
  server.bindAsync(
    `0.0.0.0:${TWITCH_GRPC_PORT}`,
    grpc.ServerCredentials.createInsecure(),
    (error, port) => {
      if (error) {
        log.error("failed to bind gRPC server", { error_message: error.message });
        process.exit(1);
      }
      log.info("gRPC server started", {
        port,
        transport: TWITCH_EVENT_TRANSPORT,
        webhook_mode: TWITCH_EVENT_TRANSPORT === "webhook",
      });
    },
  );
}
