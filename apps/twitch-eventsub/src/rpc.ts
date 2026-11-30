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
    list: async () => {
      log.info("subscription list requested by backend");
      const subscriptions = await getEventSubList();
      log.info("subscription list returned to backend", { count: subscriptions.length });
      return subscriptions;
    },

    add: async (payload: { channelId: number; channelName: string; type: string }) => {
      if (!["stream.online", "stream.offline", "channel.update"].includes(payload.type)) {
        throw new Error(`Unsupported subscription type: ${payload.type}`);
      }
      const channelId = Number(payload.channelId);
      const channelName = String(payload.channelName ?? "");
      log.info("subscription add requested by backend", {
        type: payload.type,
        channel_id: channelId,
        channel_name: channelName,
      });
      const status = await subscribeByType(
        payload.type as "stream.online" | "stream.offline" | "channel.update",
        channelId,
        channelName,
      );
      log.info("subscription add completed", {
        type: payload.type,
        channel_id: channelId,
        channel_name: channelName,
        status,
      });
      return status;
    },

    delete: async (payload: { ids: string[] }) => {
      const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];
      log.info("subscription delete requested by backend", { count: ids.length, subscription_ids: ids });
      for (const id of ids) {
        await deleteSubscriptionById(id);
      }
      log.info("subscription delete completed", { count: ids.length });
      return { deleted: ids.length };
    },

    reconcile: async (payload: { channels?: ChannelRef[] }) => {
      const channels = (payload.channels ?? [])
        .map((channel) => ({
          channelId: Number(channel.channelId),
          channelName: String(channel.channelName ?? ""),
        }))
        .filter((channel) => Number.isSafeInteger(channel.channelId) && channel.channelId > 0);
      log.info("subscription reconcile requested by backend", { channels: channels.length });
      const result = await ensureEventSubTransport(channels);
      log.info("subscription reconcile completed", { channels: channels.length, ...result });
      return result;
    },

    "shard-disabled": async () => {
      log.info("conduit shard-disabled subscription requested by backend");
      const status = await subscribeToShardDisabled();
      log.info("conduit shard-disabled subscription completed", { status });
      return status;
    },

    status: async () => {
      log.info("subscription status requested by backend");
      const subs = await getEventSubList();
      const status = {
        total: subs.length,
        online: subs.filter((sub) => sub.type === "stream.online").length,
        offline: subs.filter((sub) => sub.type === "stream.offline").length,
        transport: TWITCH_EVENT_TRANSPORT || "websocket",
      };
      log.info("subscription status returned to backend", status);
      return status;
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
