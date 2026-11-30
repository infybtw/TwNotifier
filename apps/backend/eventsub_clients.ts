import * as grpc from "@grpc/grpc-js";
import {
  KickEventSubServiceClient,
  type AddSubscriptionRequest as KickAddRequest,
  type AddSubscriptionResponse as KickAddResponse,
  type DeleteSubscriptionsRequest as KickDeleteRequest,
  type DeleteSubscriptionsResponse as KickDeleteResponse,
  type EnsureMetadataRequest as KickEnsureMetadataRequest,
  type EnsureMetadataResponse as KickEnsureMetadataResponse,
  type GetStatusRequest as KickStatusRequest,
  type GetStatusResponse as KickStatusResponse,
  type KickSubscription,
  type ListSubscriptionsRequest as KickListRequest,
  type ListSubscriptionsResponse as KickListResponse,
  type ReconcileSubscriptionsRequest as KickReconcileRequest,
  type ReconcileSubscriptionsResponse as KickReconcileResponse,
} from "@twn/shared/gen/twn/kick/v1/eventsub";
import {
  TwitchEventSubServiceClient,
  type AddSubscriptionRequest as TwitchAddRequest,
  type AddSubscriptionResponse as TwitchAddResponse,
  type DeleteSubscriptionsRequest as TwitchDeleteRequest,
  type DeleteSubscriptionsResponse as TwitchDeleteResponse,
  type EnsureShardDisabledRequest as TwitchShardDisabledRequest,
  type EnsureShardDisabledResponse as TwitchShardDisabledResponse,
  type EventSubSubscription,
  type GetStatusRequest as TwitchStatusRequest,
  type GetStatusResponse as TwitchStatusResponse,
  type ListSubscriptionsRequest as TwitchListRequest,
  type ListSubscriptionsResponse as TwitchListResponse,
  type ReconcileSubscriptionsRequest as TwitchReconcileRequest,
  type ReconcileSubscriptionsResponse as TwitchReconcileResponse,
} from "@twn/shared/gen/twn/twitch/v1/eventsub";
import { KICK_EVENTSUB_ADDR, TWITCH_EVENTSUB_ADDR } from "./config";

const DEFAULT_TIMEOUT_MS = 120_000;
const RECONCILE_TIMEOUT_MS = 30 * 60 * 1_000;

type UnaryCall<Req, Res> = (
  request: Req,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
  callback: (error: grpc.ServiceError | null, response: Res) => void,
) => grpc.ClientUnaryCall;

function unary<Req, Res>(
  call: UnaryCall<Req, Res>,
  request: Req,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Res> {
  return new Promise((resolve, reject) => {
    call(
      request,
      new grpc.Metadata(),
      { deadline: new Date(Date.now() + timeoutMs) },
      (error, response) => (error ? reject(error) : resolve(response)),
    );
  });
}

const twitch = new TwitchEventSubServiceClient(
  TWITCH_EVENTSUB_ADDR,
  grpc.credentials.createInsecure(),
);

const kick = new KickEventSubServiceClient(
  KICK_EVENTSUB_ADDR,
  grpc.credentials.createInsecure(),
);

export const twitchEventSubClient = {
  listSubscriptions: (): Promise<TwitchListResponse> =>
    unary<TwitchListRequest, TwitchListResponse>((r, m, o, c) => twitch.listSubscriptions(r, m, o, c), {}),

  addSubscription: (request: TwitchAddRequest): Promise<TwitchAddResponse> =>
    unary<TwitchAddRequest, TwitchAddResponse>((r, m, o, c) => twitch.addSubscription(r, m, o, c), request),

  deleteSubscriptions: (request: TwitchDeleteRequest): Promise<TwitchDeleteResponse> =>
    unary<TwitchDeleteRequest, TwitchDeleteResponse>((r, m, o, c) => twitch.deleteSubscriptions(r, m, o, c), request),

  reconcileSubscriptions: (request: TwitchReconcileRequest): Promise<TwitchReconcileResponse> =>
    unary<TwitchReconcileRequest, TwitchReconcileResponse>(
      (r, m, o, c) => twitch.reconcileSubscriptions(r, m, o, c),
      request,
      RECONCILE_TIMEOUT_MS,
    ),

  ensureShardDisabled: (request: TwitchShardDisabledRequest): Promise<TwitchShardDisabledResponse> =>
    unary<TwitchShardDisabledRequest, TwitchShardDisabledResponse>(
      (r, m, o, c) => twitch.ensureShardDisabled(r, m, o, c),
      request,
    ),

  getStatus: (request: TwitchStatusRequest): Promise<TwitchStatusResponse> =>
    unary<TwitchStatusRequest, TwitchStatusResponse>((r, m, o, c) => twitch.getStatus(r, m, o, c), request),
};

export const kickEventSubClient = {
  listSubscriptions: (): Promise<KickListResponse> =>
    unary<KickListRequest, KickListResponse>((r, m, o, c) => kick.listSubscriptions(r, m, o, c), {}),

  addSubscription: (request: KickAddRequest): Promise<KickAddResponse> =>
    unary<KickAddRequest, KickAddResponse>((r, m, o, c) => kick.addSubscription(r, m, o, c), request),

  deleteSubscriptions: (request: KickDeleteRequest): Promise<KickDeleteResponse> =>
    unary<KickDeleteRequest, KickDeleteResponse>((r, m, o, c) => kick.deleteSubscriptions(r, m, o, c), request),

  reconcileSubscriptions: (request: KickReconcileRequest): Promise<KickReconcileResponse> =>
    unary<KickReconcileRequest, KickReconcileResponse>(
      (r, m, o, c) => kick.reconcileSubscriptions(r, m, o, c),
      request,
      RECONCILE_TIMEOUT_MS,
    ),

  ensureMetadata: (request: KickEnsureMetadataRequest): Promise<KickEnsureMetadataResponse> =>
    unary<KickEnsureMetadataRequest, KickEnsureMetadataResponse>(
      (r, m, o, c) => kick.ensureMetadata(r, m, o, c),
      request,
    ),

  getStatus: (request: KickStatusRequest): Promise<KickStatusResponse> =>
    unary<KickStatusRequest, KickStatusResponse>((r, m, o, c) => kick.getStatus(r, m, o, c), request),
};

export type { EventSubSubscription as TwitchProtoSubscription, KickSubscription as KickProtoSubscription };
