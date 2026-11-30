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
    list: async () => getKickSubscriptions(),

    add: async (payload: { channelId: number }) => {
      return subscribeToKickChannelOnline(Number(payload.channelId));
    },

    delete: async (payload: { ids: string[] }) => {
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      for (const id of ids) {
        await deleteKickSubscriptionById(String(id));
      }
      return { deleted: ids.length };
    },

    reconcile: async (payload: { channelIds?: unknown }) => {
      return reconcileKickSubscriptions(channelIds(payload));
    },

    "ensure-metadata": async (payload: { channelIds?: unknown }) => {
      await ensureKickMetadataSubscriptions(channelIds(payload));
      return { ok: true };
    },

    status: async () => {
      const subs = await getKickSubscriptions();
      return {
        total: subs.length,
        livestream: subs.filter((sub) => sub.event === "livestream.status.updated").length,
      };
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
