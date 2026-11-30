import * as grpc from "@grpc/grpc-js";
import {
  KickEventSubServiceService,
  type KickEventSubServiceServer,
  type KickSubscription as ProtoKickSubscription,
} from "@twn/shared/gen/twn/kick/v1/eventsub";
import { KICK_GRPC_PORT } from "./config";
import logger from "./logger";
import {
  deleteKickSubscriptionById,
  ensureKickMetadataSubscriptions,
  getKickSubscriptions,
  reconcileKickSubscriptions,
  subscribeToKickChannelOnline,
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
  fn: (request: Request) => Promise<Response>,
): grpc.handleUnaryCall<Request, Response> {
  return (call, callback) => {
    void fn(call.request).then(
      (response) => callback(null, response),
      (error) => callback(toServiceError(error)),
    );
  };
}

const implementation: KickEventSubServiceServer = {
  listSubscriptions: handle(async () => {
    log.info("subscription list requested by backend");
    const subscriptions = await getKickSubscriptions();
    log.info("subscription list returned to backend", { count: subscriptions.length });
    return { subscriptions: subscriptions.map(toProto) };
  }),

  addSubscription: handle(async (request) => {
    const channelId = Number(request.channelId);
    log.info("subscription add requested by backend", { channel_id: channelId });
    const status = await subscribeToKickChannelOnline(channelId);
    log.info("subscription add completed", { channel_id: channelId, status });
    return { status };
  }),

  deleteSubscriptions: handle(async (request) => {
    log.info("subscription delete requested by backend", {
      count: request.ids.length,
      subscription_ids: request.ids,
    });
    for (const id of request.ids) {
      await deleteKickSubscriptionById(id);
    }
    log.info("subscription delete completed", { count: request.ids.length });
    return { deleted: request.ids.length };
  }),

  reconcileSubscriptions: handle(async (request) => {
    const ids = channelIds(request.channelIds);
    log.info("subscription reconcile requested by backend", { channels: ids.length });
    const result = await reconcileKickSubscriptions(ids);
    log.info("subscription reconcile completed", { channels: ids.length, ...result });
    return result;
  }),

  ensureMetadata: handle(async (request) => {
    const ids = channelIds(request.channelIds);
    log.info("subscription metadata ensure requested by backend", { channels: ids.length });
    await ensureKickMetadataSubscriptions(ids);
    log.info("subscription metadata ensure completed", { channels: ids.length });
    return { ok: true };
  }),

  getStatus: handle(async () => {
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
