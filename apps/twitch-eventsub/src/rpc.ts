import logger from "./logger";
import { serveRpc } from "./nats";
import {
  deleteSubscriptionById,
  ensureEventSubTransport,
  getEventSubList,
  subscribeByType,
  subscribeToShardDisabled,
  type ChannelRef,
} from "./subscriptions";
import { TWITCH_EVENT_TRANSPORT } from "./config";
import { handleTwitchWebhook } from "./webhook";

const log = logger.getSubLogger({ name: "twitch-eventsub:rpc" });

export async function startSubscriptionRpc(): Promise<void> {
  await serveRpc("twn.rpc.twitch.subscriptions", {
    list: async () => getEventSubList(),

    add: async (payload: { channelId: number; channelName: string; type: string }) => {
      if (!["stream.online", "stream.offline", "channel.update"].includes(payload.type)) {
        throw new Error(`Unsupported subscription type: ${payload.type}`);
      }
      return subscribeByType(
        payload.type as "stream.online" | "stream.offline" | "channel.update",
        Number(payload.channelId),
        String(payload.channelName ?? ""),
      );
    },

    delete: async (payload: { ids: string[] }) => {
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      for (const id of ids) {
        await deleteSubscriptionById(String(id));
      }
      return { deleted: ids.length };
    },

    reconcile: async (payload: { channels?: ChannelRef[] }) => {
      const channels = (payload.channels ?? [])
        .map((channel) => ({
          channelId: Number(channel.channelId),
          channelName: String(channel.channelName ?? ""),
        }))
        .filter((channel) => Number.isSafeInteger(channel.channelId) && channel.channelId > 0);
      return ensureEventSubTransport(channels);
    },

    "shard-disabled": async () => subscribeToShardDisabled(),

    status: async () => {
      const subs = await getEventSubList();
      return {
        total: subs.length,
        online: subs.filter((sub) => sub.type === "stream.online").length,
        offline: subs.filter((sub) => sub.type === "stream.offline").length,
        transport: TWITCH_EVENT_TRANSPORT || "websocket",
      };
    },
  });

  // The backend exposes the public callback URL and forwards raw requests
  // here, so Cloudflare Tunnel routes remain unchanged.
  await serveRpc("twn.rpc.twitch.webhook", {
    handle: async (payload: { rawBody: string; headers: Record<string, string> }) => {
      if (TWITCH_EVENT_TRANSPORT !== "webhook") {
        return { status: 404, body: "Not Found", contentType: "text/plain" };
      }
      const result = await handleTwitchWebhook({
        rawBody: String(payload.rawBody ?? ""),
        headers: new Headers(payload.headers ?? {}),
      });
      return { ...result, contentType: "text/plain" };
    },
  });

  log.info("subscription RPC ready");
}
