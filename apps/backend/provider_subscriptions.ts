import { getChannelByChannelIdAndPlatform, getChannelFollowersByChannelIdAndPlatform, getChannelsWithFollowersByPlatform } from "./database/db";
import logger from "./logger";
import { requestRpc } from "./nats";

const log = logger.getSubLogger({ name: "provider-subscriptions" });

const TWITCH_RPC = "twn.rpc.twitch.subscriptions";
const KICK_RPC = "twn.rpc.kick.subscriptions";

export type ProgressCallback = (progress: { current: number; total: number; phase: string }) => void;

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

// --- Twitch ---------------------------------------------------------------

export async function getEventSubList(): Promise<TwitchEventSubSubscription[]> {
  return requestRpc<TwitchEventSubSubscription[]>(`${TWITCH_RPC}.list`);
}

export async function subscribeToChannelOnline(broadcasterId: number, broadcaster_name: string): Promise<number> {
  try {
    return await requestRpc<number>(`${TWITCH_RPC}.add`, {
      channelId: broadcasterId,
      channelName: broadcaster_name,
      type: "stream.online",
    });
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

export async function subscribeToChannelOffline(broadcasterId: number, broadcaster_name: string): Promise<number> {
  try {
    return await requestRpc<number>(`${TWITCH_RPC}.add`, {
      channelId: broadcasterId,
      channelName: broadcaster_name,
      type: "stream.offline",
    });
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

export async function subscribeToChannelUpdate(broadcasterId: number, broadcaster_name: string): Promise<number> {
  try {
    return await requestRpc<number>(`${TWITCH_RPC}.add`, {
      channelId: broadcasterId,
      channelName: broadcaster_name,
      type: "channel.update",
    });
  } catch (error) {
    return providerFailure("twitch", error);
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
    await requestRpc<{ deleted: number }>(`${TWITCH_RPC}.delete`, { ids: [subs[i].id] });
    onProgress?.({ current: i + 1, total: subs.length, phase: "Deleting subscriptions" });
  }
}

export async function subscribeToShardDisabled(): Promise<number> {
  try {
    return await requestRpc<number>(`${TWITCH_RPC}.shard-disabled`);
  } catch (error) {
    return providerFailure("twitch", error);
  }
}

/** Delegates transport repair/creation to the Twitch service on startup. */
export async function reconcileTwitchSubscriptions(): Promise<{ deleted: number; created: number }> {
  return requestRpc<{ deleted: number; created: number }>(
    `${TWITCH_RPC}.reconcile`,
    { channels: await twitchChannels() },
    30 * 60 * 1_000,
  );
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
  return requestRpc<KickSubscription[]>(`${KICK_RPC}.list`);
}

export async function subscribeToKickChannelOnline(broadcasterId: number): Promise<number> {
  try {
    return await requestRpc<number>(`${KICK_RPC}.add`, { channelId: broadcasterId });
  } catch (error) {
    return providerFailure("kick", error);
  }
}

export async function subscribeToKickChannelsOnline(channelIds: number[], onProgress?: ProgressCallback): Promise<void> {
  for (let i = 0; i < channelIds.length; i++) {
    await subscribeToKickChannelOnline(channelIds[i]);
    onProgress?.({ current: i + 1, total: channelIds.length, phase: "Subscribing online" });
  }
}

export async function deleteKickSubscription(sub: KickSubscription): Promise<void> {
  await requestRpc<{ deleted: number }>(`${KICK_RPC}.delete`, { ids: [sub.id] });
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
  return requestRpc<{ created: number }>(
    `${KICK_RPC}.reconcile`,
    { channelIds: channels.map((channel) => channel.channel_id) },
    30 * 60 * 1_000,
  );
}
