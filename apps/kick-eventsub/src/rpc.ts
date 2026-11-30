import {
  deleteKickSubscriptionById,
  ensureKickMetadataSubscriptions,
  getKickSubscriptions,
  reconcileKickSubscriptions,
  subscribeToKickChannelOnline,
} from "./subscriptions";
import { serveRpc } from "./nats";
import { handleKickWebhook } from "./webhook";
import logger from "./logger";

const log = logger.getSubLogger({ name: "kick-eventsub:rpc" });

function channelIds(payload: { channelIds?: unknown }): number[] {
  return (Array.isArray(payload.channelIds) ? payload.channelIds : [])
    .map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0);
}

export async function startSubscriptionRpc(): Promise<void> {
  await serveRpc("twn.rpc.kick.subscriptions", {
    list: async () => {
      log.info("subscription list requested by backend");
      const subscriptions = await getKickSubscriptions();
      log.info("subscription list returned to backend", { count: subscriptions.length });
      return subscriptions;
    },

    add: async (payload: { channelId: number }) => {
      const channelId = Number(payload.channelId);
      log.info("subscription add requested by backend", { channel_id: channelId });
      const status = await subscribeToKickChannelOnline(channelId);
      log.info("subscription add completed", { channel_id: channelId, status });
      return status;
    },

    delete: async (payload: { ids: string[] }) => {
      const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];
      log.info("subscription delete requested by backend", { count: ids.length, subscription_ids: ids });
      for (const id of ids) {
        await deleteKickSubscriptionById(id);
      }
      log.info("subscription delete completed", { count: ids.length });
      return { deleted: ids.length };
    },

    reconcile: async (payload: { channelIds?: unknown }) => {
      const ids = channelIds(payload);
      log.info("subscription reconcile requested by backend", { channels: ids.length });
      const result = await reconcileKickSubscriptions(ids);
      log.info("subscription reconcile completed", { channels: ids.length, ...result });
      return result;
    },

    "ensure-metadata": async (payload: { channelIds?: unknown }) => {
      const ids = channelIds(payload);
      log.info("subscription metadata ensure requested by backend", { channels: ids.length });
      await ensureKickMetadataSubscriptions(ids);
      log.info("subscription metadata ensure completed", { channels: ids.length });
      return { ok: true };
    },

    status: async () => {
      log.info("subscription status requested by backend");
      const subs = await getKickSubscriptions();
      const status = {
        total: subs.length,
        livestream: subs.filter((sub) => sub.event === "livestream.status.updated").length,
      };
      log.info("subscription status returned to backend", status);
      return status;
    },
  });

  await serveRpc("twn.rpc.kick.webhook", {
    handle: async (payload: { rawBody: string; headers: Record<string, string> }) => {
      const result = await handleKickWebhook({
        rawBody: String(payload.rawBody ?? ""),
        headers: new Headers(payload.headers ?? {}),
      });
      return {
        status: result.status,
        body: JSON.stringify(result.body),
        contentType: "application/json",
      };
    },
  });

  log.info("subscription RPC ready");
}
