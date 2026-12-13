import { sleep } from "bun";
import { KICK_APP_TOKEN, KICK_API } from "./config";
import logger from "./logger";
import { getKickAppToken } from "./auth";

const log = logger.getSubLogger({ name: "kick-eventsub:subscriptions" });

export interface SubscriptionActionOptions {
  noRetry?: boolean;
}

export interface SubscriptionActionResult {
  status: number;
  error?: string;
  retryAfterMs?: number;
}

const DEFAULT_RATE_LIMIT_DELAY_MS = 10_000;
const MIN_RATE_LIMIT_DELAY_MS = 1_000;
const MAX_RATE_LIMIT_DELAY_MS = 60_000;

function parseRetryAfterMs(res: Response, fallbackMs = DEFAULT_RATE_LIMIT_DELAY_MS): number {
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_RATE_LIMIT_DELAY_MS, Math.max(MIN_RATE_LIMIT_DELAY_MS, Math.round(seconds * 1_000)));
    }
  }
  return fallbackMs;
}

interface KickGetSubscriptionsResponse {
  data: KickSubscriptionData[],
  message: string
}

export interface KickSubscriptionData {
  app_id: string,
  broadcaster_user_id: number,
  created_at: string,
  event: string,
  id: string,
  method: string,
  updated_at: string,
  version: number
}


export async function subscribeToKickChannelOnlineDetailed(
  broadcasterId: number,
  options: SubscriptionActionOptions = {},
): Promise<SubscriptionActionResult> {
  // Раздельные запросы: конфликт уже существующей status-подписки не должен
  // мешать созданию metadata-подписки.
  for (const event of ["livestream.status.updated", "livestream.metadata.updated"]) {
    const result = await subscribeToKickEventDetailed(broadcasterId, event, options);
    if (result.status !== 202) return result;
  }
  return { status: 202 };
}

export async function subscribeToKickChannelOnline(broadcasterId: number): Promise<number> {
  const result = await subscribeToKickChannelOnlineDetailed(broadcasterId);
  return result.status === 202 ? 202 : -1;
}

async function subscribeToKickEventDetailed(
  broadcasterId: number,
  event: string,
  options: SubscriptionActionOptions = {},
  authRetried = false,
): Promise<SubscriptionActionResult> {
  let res: Response;
  try {
    res = await fetch(`${KICK_API}/public/v1/events/subscriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KICK_APP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        broadcaster_user_id: broadcasterId,
        events: [
          {
            name: event,
            version: 1,
          },
        ],
        method: "webhook",
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("subscription network error", { event, broadcaster_id: broadcasterId, error_message: message });
    return { status: 0, error: message };
  }

  const data = await res.json().catch(() => ({} as Record<string, any>));

  if (res.status === 200 || res.status === 201 || res.status === 409) {
    if (res.status !== 409 && (!data?.data?.length || data.data.some((sub: { error?: string }) => sub.error))) {
      // Kick can report an existing subscription as a per-event error in a
      // successful response. Confirm it exists rather than swallowing errors.
      const existing = await getKickSubscriptions();
      if (!existing.some((sub) => Number(sub.broadcaster_user_id) === broadcasterId && sub.event === event && sub.version === 1)) {
        const eventError = data?.data?.find((sub: { error?: string }) => sub.error)?.error || data?.message || "Subscription event error";
        log.error("subscription event error", { event, broadcaster_id: broadcasterId, data });
        return { status: -1, error: String(eventError) };
      }
    }
    const created = data?.data?.[0];
    log.info(res.status === 409 ? "subscription already exists" : "subscription created", {
      event,
      broadcaster_id: broadcasterId,
      subscription_id: created?.id,
      subscription_status: created?.status,
      version: created?.version,
      http_status: res.status,
    });
    return { status: 202 };
  }
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res);
    const errorMessage = data?.message || "Rate limit exceeded";
    log.warn("eventsub error: rate limit", {
      event,
      broadcaster_id: broadcasterId,
      retry_after_ms: retryAfterMs,
      error_message: errorMessage,
    });
    if (options.noRetry) {
      return { status: 429, error: errorMessage, retryAfterMs };
    }
    await sleep(retryAfterMs);
    return subscribeToKickEventDetailed(broadcasterId, event, options, authRetried);
  }
  if (res.status === 401) {
    const errorMessage = data?.message || "Unauthorized";
    log.warn("eventsub error: unauthorized", {
      event,
      broadcaster_id: broadcasterId,
      error_message: errorMessage,
    });
    if (!authRetried) {
      await getKickAppToken();
      if (!options.noRetry) await sleep(DEFAULT_RATE_LIMIT_DELAY_MS);
      return subscribeToKickEventDetailed(broadcasterId, event, options, true);
    }
    return { status: 401, error: errorMessage };
  }

  const errorMessage = data?.message || `HTTP ${res.status}`;
  log.error("subscription error", {
    event,
    broadcaster_id: broadcasterId,
    http_status: res.status,
    error_message: errorMessage,
  });
  return { status: res.status || -1, error: errorMessage };
}

async function subscribeToKickEvent(broadcasterId: number, event: string): Promise<number> {
  const result = await subscribeToKickEventDetailed(broadcasterId, event);
  return result.status === 202 ? 202 : -1;
}

/** Upgrade existing active subscriptions without recreating or enabling disconnected ones. */
export async function ensureKickMetadataSubscriptions(channelIds: number[]): Promise<void> {
  const subscriptions = await getKickSubscriptions();
  const activeChannels = new Set(subscriptions.filter((sub) => sub.event === "livestream.status.updated").map((sub) => Number(sub.broadcaster_user_id)));
  const metadataChannels = new Set(subscriptions.filter((sub) => sub.event === "livestream.metadata.updated").map((sub) => Number(sub.broadcaster_user_id)));
  for (const channelId of channelIds) {
    if (activeChannels.has(channelId) && !metadataChannels.has(channelId)) {
      if (await subscribeToKickEvent(channelId, "livestream.metadata.updated") !== 202) {
        throw new Error(`Failed to subscribe to Kick metadata for ${channelId}`);
      }
    }
  }
}

/**
 * Creates missing status/metadata subscriptions for followed channels. The
 * backend owns the follower list and sends it with every reconcile request.
 */
export async function reconcileKickSubscriptions(channelIds: number[]): Promise<{ created: number }> {
  const subscriptions = await getKickSubscriptions();
  const activeChannels = new Set(subscriptions.filter((sub) => sub.event === "livestream.status.updated").map((sub) => Number(sub.broadcaster_user_id)));
  const metadataChannels = new Set(subscriptions.filter((sub) => sub.event === "livestream.metadata.updated").map((sub) => Number(sub.broadcaster_user_id)));
  let created = 0;

  for (const channelId of channelIds) {
    if (!activeChannels.has(channelId)) {
      const result = await subscribeToKickChannelOnline(channelId);
      if (result !== 202) {
        throw new Error(`Failed to reconcile Kick subscription for ${channelId}`);
      }
      created += 2;
      continue;
    }
    if (!metadataChannels.has(channelId)) {
      if (await subscribeToKickEvent(channelId, "livestream.metadata.updated") !== 202) {
        throw new Error(`Failed to reconcile Kick metadata subscription for ${channelId}`);
      }
      created += 1;
    }
  }

  log.info("kick subscriptions reconciled", { channels: channelIds.length, created });
  return { created };
}

export async function getKickSubscriptions(): Promise<KickSubscriptionData[]> {
  const res = await fetch(`${KICK_API}/public/v1/events/subscriptions`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${KICK_APP_TOKEN}`,
    }
  })

  switch (res.status) {
    case 200:
      const data: KickGetSubscriptionsResponse = await res.json()
      return data.data
    case 401:
      log.warn("get subscriptions error: unauthorized", {
        status: res.status
      })
      await getKickAppToken();
      await sleep(10000);
      return getKickSubscriptions()
    default:
      await sleep(10000);
      return getKickSubscriptions()
  }
}

export type ProgressCallback = (progress: { current: number; total: number; phase: string }) => void;

export async function deleteKickSubscriptions(subs: KickSubscriptionData[], onProgress?: ProgressCallback): Promise<void> {
  for (let i = 0; i < subs.length; i++) {
    await deleteKickSubscription(subs[i]);
    if (onProgress) {
      onProgress({ current: i + 1, total: subs.length, phase: "Deleting subscriptions" });
    }
  }
}

export async function subscribeToKickChannelsOnline(channelIds: number[], onProgress?: ProgressCallback): Promise<void> {
  for (let i = 0; i < channelIds.length; i++) {
    await subscribeToKickChannelOnline(channelIds[i]);
    if (onProgress) {
      onProgress({ current: i + 1, total: channelIds.length, phase: "Subscribing online" });
    }
  }
}

export async function deleteKickSubscriptionByIdDetailed(
  id: string,
  options: SubscriptionActionOptions = {},
  authRetried = false,
): Promise<SubscriptionActionResult> {
  if (!options.noRetry) {
    await deleteKickSubscription({ id, event: "unknown", broadcaster_user_id: 0 } as KickSubscriptionData);
    return { status: 204 };
  }

  const url = new URL(`${KICK_API}/public/v1/events/subscriptions`);
  url.searchParams.set("id", id);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${KICK_APP_TOKEN}`,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn("delete subscription network error", { subscription_id: id, error_message: message });
    return { status: 0, error: message };
  }

  if (res.status === 204 || res.status === 404) {
    log.info("sub deleted", { subscription_id: id, status: res.status });
    return { status: res.status };
  }

  const data = await res.json().catch(() => ({} as Record<string, any>));
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res);
    const errorMessage = data?.message || "Rate limit exceeded";
    log.warn("delete subscription rate limit", { subscription_id: id, retry_after_ms: retryAfterMs, error_message: errorMessage });
    return { status: 429, error: errorMessage, retryAfterMs };
  }
  if (res.status === 401 && !authRetried) {
    log.warn("delete subscription unauthorized, refreshing token", { subscription_id: id });
    await getKickAppToken();
    return deleteKickSubscriptionByIdDetailed(id, options, true);
  }

  const errorMessage = data?.message || `HTTP ${res.status}`;
  log.warn("delete subscription error", { subscription_id: id, status: res.status, error_message: errorMessage });
  return { status: res.status || -1, error: errorMessage };
}

export async function deleteKickSubscriptionById(id: string): Promise<void> {
  await deleteKickSubscription({ id, event: "unknown", broadcaster_user_id: 0 } as KickSubscriptionData);
}

export async function deleteKickSubscription(sub: KickSubscriptionData): Promise<void>{
  const url = new URL(`${KICK_API}/public/v1/events/subscriptions`)
  url.searchParams.set("id", sub.id)

  const res = await fetch(url, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${KICK_APP_TOKEN}`,
    }
  })

  switch (res.status) {
    case 204:
      log.info("sub deleted", {
        type: sub.event,
        broadcaster_id: sub.broadcaster_user_id,
        status: res.status,
      })
      break
    case 401:
      log.warn("delete subscription error: unauthorized", {
        type: sub.event,
        broadcaster_id: sub.broadcaster_user_id,
        status: res.status
      })
      await getKickAppToken();
      await sleep(10000);
      return deleteKickSubscription(sub)
    case 404:
      // Already removed: deletion is idempotent.
      break
    default:
      log.warn("delete subscription error", {
        type: sub.event,
        broadcaster_id: sub.broadcaster_user_id,
        status: res.status
      })
      await sleep(10000)
      return deleteKickSubscription(sub)
  }
}
