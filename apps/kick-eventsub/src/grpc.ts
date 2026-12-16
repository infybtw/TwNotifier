import { grpc } from "@twn/shared";
import {
  KickEventSubServiceService,
  type KickEventSubServiceServer,
  type KickSubscription as ProtoKickSubscription,
} from "@twn/shared/gen/twn/kick/v1/eventsub";
import { KICK_GRPC_PORT } from "./config";
import logger from "./logger";
import { grpcRequestDurationSeconds, grpcRequestsTotal } from "./metrics";
import {
  deleteKickSubscriptionByIdDetailed,
  ensureKickMetadataSubscriptions,
  getKickSubscriptions,
  reconcileKickSubscriptions,
  subscribeToKickChannelOnlineDetailed,
  type KickSubscriptionData,
} from "./subscriptions";

const log = logger.getSubLogger({ name: "kick-eventsub:grpc" });

function toProto(subscription: KickSubscriptionData): ProtoKickSubscription {
  return {
    id: subscription.id,
    appId: subscription.app_id,
    broadcasterUserId: BigInt(subscription.broadcaster_user_id),
    event: subscription.event,
    version: subscription.version,
    method: subscription.method,
    createdAt: subscription.created_at,
    updatedAt: subscription.updated_at,
  };
}

function channelIds(ids: readonly bigint[]): number[] {
  return ids
    .map((id) => Number(id))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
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

const implementation: KickEventSubServiceServer = {
  listSubscriptions: handle("listSubscriptions", async () => {
    log.info("subscription list requested by backend");
    const subscriptions = await getKickSubscriptions();
    log.info("subscription list returned to backend", { count: subscriptions.length });
    return { subscriptions: subscriptions.map(toProto) };
  }),

  addSubscription: handle("addSubscription", async (request) => {
    const channelId = Number(request.channelId);
    log.info("subscription add requested by backend", { channel_id: channelId, no_retry: request.noRetry });
    const result = await subscribeToKickChannelOnlineDetailed(channelId, { noRetry: request.noRetry });
    log.info("subscription add completed", { channel_id: channelId, status: result.status, error: result.error });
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
      const result = await deleteKickSubscriptionByIdDetailed(id, { noRetry: request.noRetry });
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
    const ids = channelIds(request.channelIds);
    log.info("subscription reconcile requested by backend", { channels: ids.length });
    const result = await reconcileKickSubscriptions(ids);
    log.info("subscription reconcile completed", { channels: ids.length, ...result });
    return result;
  }),

  ensureMetadata: handle("ensureMetadata", async (request) => {
    const ids = channelIds(request.channelIds);
    log.info("subscription metadata ensure requested by backend", { channels: ids.length });
    await ensureKickMetadataSubscriptions(ids);
    log.info("subscription metadata ensure completed", { channels: ids.length });
    return { ok: true };
  }),

  getStatus: handle("getStatus", async () => {
    log.info("subscription status requested by backend");
    const subscriptions = await getKickSubscriptions();
    const status = {
      total: subscriptions.length,
      livestream: subscriptions.filter((subscription) => subscription.event === "livestream.status.updated").length,
    };
    log.info("subscription status returned to backend", status);
    return status;
  }),

};

export function startGrpcServer(): void {
  const server = new grpc.Server();
  server.addService(KickEventSubServiceService, implementation);
  server.bindAsync(
    `0.0.0.0:${KICK_GRPC_PORT}`,
    grpc.ServerCredentials.createInsecure(),
    (error, port) => {
      if (error) {
        log.error("failed to bind gRPC server", { error_message: error.message });
        process.exit(1);
      }
      log.info("gRPC server started", { port });
    },
  );
}
