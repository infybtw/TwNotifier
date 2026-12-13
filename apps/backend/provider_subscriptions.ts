import type { EventSubSubscription as TwitchProtoSubscription } from "@twn/shared/gen/twn/twitch/v1/eventsub";
import type { KickSubscription as KickProtoSubscription } from "@twn/shared/gen/twn/kick/v1/eventsub";
import {
  getChannelByChannelIdAndPlatform,
  getChannelFollowersByChannelIdAndPlatform,
  getChannelsWithFollowersByPlatform,
} from "./database/db";
import { kickEventSubClient, twitchEventSubClient } from "./eventsub_clients";
import logger from "./logger";

const log = logger.getSubLogger({ name: "provider-subscriptions" });

export type ProgressCallback = (progress: { current: number; total: number; phase: string }) => void;

export interface ProviderSubscriptionActionResult {
  status: number;
  error?: string;
  retryAfterMs?: number;
}

export interface KickSubscription {
  app_id: string;
  broadcaster_user_id: number;
  created_at: string;
  event: string;
  id: string;
  method: string;
  updated_at: string;
  version: number;
}

interface ChannelRef {
  channelId: number;
  channelName: string;
}

async function twitchChannels(): Promise<ChannelRef[]> {
  const channels = await getChannelsWithFollowersByPlatform("twitch");
  return channels.map((channel) => ({
    channelId: channel.channel_id,
    channelName: channel.channel_name,
  }));
}

function providerFailure(service: "twitch" | "kick", error: unknown): number {
  log.error(`${service} subscription RPC failed`, {
    error_message: error instanceof Error ? error.message : String(error),
  });
  return -1;
}

function mapTwitchSubscription(subscription: TwitchProtoSubscription): TwitchEventSubSubscription {
  return {
    id: subscription.id,
    status: subscription.status as TwitchEventSubSubscription["status"],
    type: subscription.type,
    version: subscription.version,
    condition: { ...subscription.condition },
    created_at: subscription.createdAt,
    cost: subscription.cost,
    transport: {
      method: (subscription.transport?.method || "conduit") as TwitchEventSubSubscription["transport"]["method"],
      callback: subscription.transport?.callback,
      session_id: subscription.transport?.sessionId,
      connected_at: subscription.transport?.connectedAt,
      disconnected_at: subscription.transport?.disconnectedAt,
      conduit_id: subscription.transport?.conduitId,
    },
  };
}

function mapKickSubscription(subscription: KickProtoSubscription): KickSubscription {
  return {
    app_id: subscription.appId,
    broadcaster_user_id: Number(subscription.broadcasterUserId),
    created_at: subscription.createdAt,
    event: subscription.event,
    id: subscription.id,
    method: subscription.method,
    updated_at: subscription.updatedAt,
    version: subscription.version,
  };
}

function twitchChannelRequests(channels: ChannelRef[]) {
  return channels.map((channel) => ({
    channelId: BigInt(channel.channelId),
    channelName: channel.channelName,
  }));
}

// --- Twitch ---------------------------------------------------------------

export async function getEventSubList(): Promise<TwitchEventSubSubscription[]> {
  const response = await twitchEventSubClient.listSubscriptions();
  return response.subscriptions.map(mapTwitchSubscription);
}

export async function subscribeToChannelOnline(broadcasterId: number, broadcaster_name: string): Promise<number> {
  try {
    const response = await twitchEventSubClient.addSubscription({
      channelId: BigInt(broadcasterId),
      channelName: broadcaster_name,
      type: "stream.online",
      noRetry: false,
    });
    return response.status;
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

export async function subscribeToChannelOffline(broadcasterId: number, broadcaster_name: string): Promise<number> {
  try {
    const response = await twitchEventSubClient.addSubscription({
      channelId: BigInt(broadcasterId),
      channelName: broadcaster_name,
      type: "stream.offline",
      noRetry: false,
    });
    return response.status;
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

export async function subscribeToChannelUpdate(broadcasterId: number, broadcaster_name: string): Promise<number> {
  try {
    const response = await twitchEventSubClient.addSubscription({
      channelId: BigInt(broadcasterId),
      channelName: broadcaster_name,
      type: "channel.update",
      noRetry: false,
    });
    return response.status;
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

export async function addTwitchSubscriptionDetailed(
  type: "stream.online" | "stream.offline" | "channel.update",
  broadcasterId: number,
  broadcasterName: string,
): Promise<ProviderSubscriptionActionResult> {
  try {
    const response = await twitchEventSubClient.addSubscription({
      channelId: BigInt(broadcasterId),
      channelName: broadcasterName,
      type,
      noRetry: true,
    });
    return {
      status: response.status,
      error: response.error || undefined,
      retryAfterMs: response.retryAfterMs || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    providerFailure("twitch", error);
    return { status: 0, error: message };
  }
}

export async function deleteTwitchSubscriptionDetailed(id: string): Promise<ProviderSubscriptionActionResult> {
  try {
    const response = await twitchEventSubClient.deleteSubscriptions({ ids: [id], noRetry: true });
    return {
      status: response.status || (response.deleted > 0 ? 204 : -1),
      error: response.error || undefined,
      retryAfterMs: response.retryAfterMs || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    providerFailure("twitch", error);
    return { status: 0, error: message };
  }
}

export async function ensureTwitchShardDisabledDetailed(): Promise<ProviderSubscriptionActionResult> {
  try {
    const response = await twitchEventSubClient.ensureShardDisabled({ noRetry: true });
    return {
      status: response.status,
      error: response.error || undefined,
      retryAfterMs: response.retryAfterMs || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    providerFailure("twitch", error);
    return { status: 0, error: message };
  }
}

export async function subscribeAllStreamsOnline(onProgress?: ProgressCallback): Promise<void> {
  await subscribeAll("stream.online", subscribeToChannelOnline, onProgress, "Subscribing online");
}

export async function subscribeAllStreamsOffline(onProgress?: ProgressCallback): Promise<void> {
  await subscribeAll("stream.offline", subscribeToChannelOffline, onProgress, "Subscribing offline");
}

export async function subscribeAllChannelUpdates(onProgress?: ProgressCallback): Promise<void> {
  await subscribeAll("channel.update", subscribeToChannelUpdate, onProgress, "Subscribing channel updates");
}

async function subscribeAll(
  type: string,
  subscribe: (channelId: number, channelName: string) => Promise<number>,
  onProgress: ProgressCallback | undefined,
  phase: string,
): Promise<void> {
  const channels = await twitchChannels();
  for (let i = 0; i < channels.length; i++) {
    await subscribe(channels[i].channelId, channels[i].channelName);
    onProgress?.({ current: i + 1, total: channels.length, phase });
  }
  log.info("twitch subscriptions reconciled", { type, count: channels.length });
}

export async function deleteSubs(
  subs: TwitchEventSubSubscription[],
  onProgress?: ProgressCallback,
): Promise<void> {
  for (let i = 0; i < subs.length; i++) {
    await twitchEventSubClient.deleteSubscriptions({ ids: [subs[i].id], noRetry: false });
    onProgress?.({ current: i + 1, total: subs.length, phase: "Deleting subscriptions" });
  }
}

export async function subscribeToShardDisabled(): Promise<number> {
  try {
    const response = await twitchEventSubClient.ensureShardDisabled({ noRetry: false });
    return response.status;
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

/** Delegates transport repair/creation to the Twitch service on startup. */
export async function reconcileTwitchSubscriptions(): Promise<{ deleted: number; created: number }> {
  const response = await twitchEventSubClient.reconcileSubscriptions({
    channels: twitchChannelRequests(await twitchChannels()),
  });
  return { deleted: response.deleted, created: response.created };
}

/** Recreates a revoked subscription when the channel still has an audience. */
export async function resubscribeRevoked(subscription: any): Promise<void> {
  const type: string | undefined = subscription?.type;
  const broadcasterId = Number(subscription?.condition?.broadcaster_user_id);
  if (!type || !Number.isSafeInteger(broadcasterId) || broadcasterId <= 0) return;

  try {
    const channel = await getChannelByChannelIdAndPlatform(broadcasterId, "twitch");
    if (!channel) return;
    const followers = await getChannelFollowersByChannelIdAndPlatform(broadcasterId, "twitch");
    if (followers.length === 0) return;

    const name = channel.channel_name ?? "";
    let result = -1;
    if (type === "stream.online") {
      result = await subscribeToChannelOnline(broadcasterId, name);
    } else if (type === "stream.offline") {
      result = await subscribeToChannelOffline(broadcasterId, name);
    } else if (type === "channel.update") {
      result = await subscribeToChannelUpdate(broadcasterId, name);
    } else {
      return;
    }

    log.warn("re-created revoked subscription", { type, broadcaster_id: broadcasterId, result });
  } catch (error) {
    log.error("failed to re-create revoked subscription", { type, broadcaster_id: broadcasterId, error });
  }
}

// --- Kick -----------------------------------------------------------------

export async function getKickSubscriptions(): Promise<KickSubscription[]> {
  const response = await kickEventSubClient.listSubscriptions();
  return response.subscriptions.map(mapKickSubscription);
}

export async function subscribeToKickChannelOnline(broadcasterId: number): Promise<number> {
  try {
    const response = await kickEventSubClient.addSubscription({ channelId: BigInt(broadcasterId), noRetry: false });
    return response.status;
  } catch (error) {
    return providerFailure("kick", error);
  }
}

export async function addKickSubscriptionDetailed(broadcasterId: number): Promise<ProviderSubscriptionActionResult> {
  try {
    const response = await kickEventSubClient.addSubscription({ channelId: BigInt(broadcasterId), noRetry: true });
    return {
      status: response.status,
      error: response.error || undefined,
      retryAfterMs: response.retryAfterMs || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    providerFailure("kick", error);
    return { status: 0, error: message };
  }
}

export async function deleteKickSubscriptionDetailed(id: string): Promise<ProviderSubscriptionActionResult> {
  try {
    const response = await kickEventSubClient.deleteSubscriptions({ ids: [id], noRetry: true });
    return {
      status: response.status || (response.deleted > 0 ? 204 : -1),
      error: response.error || undefined,
      retryAfterMs: response.retryAfterMs || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    providerFailure("kick", error);
    return { status: 0, error: message };
  }
}

export async function subscribeToKickChannelsOnline(channelIds: number[], onProgress?: ProgressCallback): Promise<void> {
  for (let i = 0; i < channelIds.length; i++) {
    await subscribeToKickChannelOnline(channelIds[i]);
    onProgress?.({ current: i + 1, total: channelIds.length, phase: "Subscribing online" });
  }
}

export async function deleteKickSubscription(sub: KickSubscription): Promise<void> {
  await kickEventSubClient.deleteSubscriptions({ ids: [sub.id], noRetry: false });
}

export async function deleteKickSubscriptions(
  subs: KickSubscription[],
  onProgress?: ProgressCallback,
): Promise<void> {
  for (let i = 0; i < subs.length; i++) {
    await deleteKickSubscription(subs[i]);
    onProgress?.({ current: i + 1, total: subs.length, phase: "Deleting subscriptions" });
  }
}

/** Delegates transport repair/creation to the Kick service on startup. */
export async function reconcileKickSubscriptions(): Promise<{ created: number }> {
  const channels = await getChannelsWithFollowersByPlatform("kick");
  const response = await kickEventSubClient.reconcileSubscriptions({
    channelIds: channels.map((channel) => BigInt(channel.channel_id)),
  });
  return { created: response.created };
}
