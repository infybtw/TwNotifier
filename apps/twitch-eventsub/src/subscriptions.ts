import { sleep } from "bun";
import {
  APP_TOKEN,
  BOT_USER_ID,
  BOT_URL,
  CLIENT_ID,
  CONDUIT_ID,
  TWITCH_EVENT_TRANSPORT,
  TWITCH_HELIX,
  TWITCH_OAUTH,
  TWITCH_WEBHOOK_PATH,
  TWITCH_WEBHOOK_SECRET,
} from "./config";
import logger from "./logger";
import { getAppToken } from "./auth";

const log = logger.getSubLogger({ name: "twitchAPI:subscriptions" });

export type ProgressCallback = (progress: { current: number; total: number; phase: string }) => void;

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
  const reset = res.headers.get("ratelimit-reset");
  if (reset) {
    const resetSeconds = Number(reset);
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
      const waitMs = Math.round(resetSeconds * 1_000 - Date.now() + 500);
      if (waitMs > 0) {
        return Math.min(MAX_RATE_LIMIT_DELAY_MS, Math.max(MIN_RATE_LIMIT_DELAY_MS, waitMs));
      }
    }
  }
  return fallbackMs;
}

function getTransport() {
  if (TWITCH_EVENT_TRANSPORT === "webhook") {
    return {
      method: "webhook",
      callback: BOT_URL + TWITCH_WEBHOOK_PATH,
      secret: TWITCH_WEBHOOK_SECRET,
    };
  }
  return {
    method: "conduit",
    conduit_id: CONDUIT_ID,
  };
}

export async function subscribeByTypeDetailed(
  type: "stream.online" | "stream.offline" | "channel.update",
  broadcasterId: number,
  broadcasterName: string,
  options: SubscriptionActionOptions = {},
  authRetried = false,
): Promise<SubscriptionActionResult> {
  const subscription = {
    type,
    version: type === "channel.update" ? "2" : "1",
    condition: {
      broadcaster_user_id: String(broadcasterId),
    },
  };

  let res: Response;
  try {
    res = await fetch(TWITCH_HELIX + "/helix/eventsub/subscriptions", {
      method: "POST",
      headers: {
        "Client-ID": CLIENT_ID,
        Authorization: `Bearer ${APP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...subscription,
        transport: getTransport(),
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("subscription network error", {
      type: subscription.type,
      broadcaster_id: broadcasterId,
      broadcaster_name: broadcasterName,
      transport: TWITCH_EVENT_TRANSPORT,
      error_message: message,
    });
    return { status: 0, error: message };
  }

  const data = await res.json().catch(() => ({} as Record<string, any>));
  const created = data?.data?.[0];

  if (res.status === 202) {
    log.info("subscription created", {
      type: subscription.type,
      broadcaster_id: broadcasterId,
      broadcaster_name: broadcasterName,
      transport: TWITCH_EVENT_TRANSPORT,
      subscription_id: created?.id,
      subscription_status: created?.status,
      version: created?.version,
    });
    return { status: 202 };
  }
  if (res.status === 409 || data?.status === 409) {
    log.info("subscription already exists", {
      type: subscription.type,
      broadcaster_id: broadcasterId,
      broadcaster_name: broadcasterName,
      transport: TWITCH_EVENT_TRANSPORT,
    });
    return { status: 409 };
  }
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res);
    const errorMessage = data?.message || "Rate limit exceeded";
    log.warn("eventsub error: rate limit", {
      type: subscription.type,
      broadcaster_id: broadcasterId,
      broadcaster_name: broadcasterName,
      transport: TWITCH_EVENT_TRANSPORT,
      retry_after_ms: retryAfterMs,
      error_message: errorMessage,
    });
    if (options.noRetry) {
      return { status: 429, error: errorMessage, retryAfterMs };
    }
    await sleep(retryAfterMs);
    return subscribeByTypeDetailed(type, broadcasterId, broadcasterName, options, authRetried);
  }
  if (res.status === 401) {
    const errorMessage = data?.message || "Unauthorized";
    log.warn("eventsub error: unauthorized", {
      type: subscription.type,
      broadcaster_id: broadcasterId,
      broadcaster_name: broadcasterName,
      transport: TWITCH_EVENT_TRANSPORT,
      error_message: errorMessage,
    });
    if (!authRetried) {
      await getAppToken();
      if (!options.noRetry) await sleep(DEFAULT_RATE_LIMIT_DELAY_MS);
      return subscribeByTypeDetailed(type, broadcasterId, broadcasterName, options, true);
    }
    return { status: 401, error: errorMessage };
  }

  const errorMessage = data?.message || `HTTP ${res.status}`;
  log.error("subscription error", {
    type: subscription.type,
    broadcaster_id: broadcasterId,
    broadcaster_name: broadcasterName,
    transport: TWITCH_EVENT_TRANSPORT,
    http_status: res.status,
    error_message: errorMessage,
  });
  return { status: res.status || -1, error: errorMessage };
}

export async function subscribeToChannelOnline(broadcasterId: number, broadcaster_name: string): Promise<number> {
  const result = await subscribeByTypeDetailed("stream.online", broadcasterId, broadcaster_name);
  return result.status === 202 || result.status === 409 ? result.status : -1;
}

export async function subscribeToChannelOffline(broadcasterId: number, broadcaster_name: string): Promise<number> {
  const result = await subscribeByTypeDetailed("stream.offline", broadcasterId, broadcaster_name);
  return result.status === 202 || result.status === 409 ? result.status : -1;
}

export async function subscribeToChannelUpdate(broadcasterId: number, broadcaster_name: string): Promise<number> {
  const result = await subscribeByTypeDetailed("channel.update", broadcasterId, broadcaster_name);
  return result.status === 202 || result.status === 409 ? result.status : -1;
}

export interface ChannelRef {
  channelId: number;
  channelName: string;
}

/** Reconcile managed subscriptions only after the selected transport is ready. */
export async function ensureEventSubTransport(channels: ChannelRef[]): Promise<{ deleted: number; created: number }> {
  const subscriptions = await getEventSubList();
  const channelTypes = ["stream.online", "stream.offline", "channel.update"];
  const currentSubscriptions = new Set<string>();
  let deleted = 0;
  let created = 0;

  for (const subscription of subscriptions) {
    const isChannelEvent = channelTypes.includes(subscription.type);
    const isShardEvent = subscription.type === "conduit.shard.disabled";
    if (!isChannelEvent && !isShardEvent) continue;

    const transport = subscription.transport;
    const matches = transport.method === TWITCH_EVENT_TRANSPORT
      && (transport.method !== "webhook" || transport.callback === BOT_URL + TWITCH_WEBHOOK_PATH)
      && (transport.method !== "conduit" || transport.conduit_id === CONDUIT_ID);

    if (!matches || (isShardEvent && TWITCH_EVENT_TRANSPORT !== "conduit")) {
      log.info("removing subscription with outdated transport", {
        subscription_id: subscription.id,
        type: subscription.type,
        previous_transport: transport.method,
        transport: TWITCH_EVENT_TRANSPORT,
      });
      await deleteSub(subscription);
      deleted++;
    } else if (isChannelEvent) {
      currentSubscriptions.add(`${subscription.type}:${subscription.condition.broadcaster_user_id}`);
    }
  }

  // Also repair missing subscriptions after an interrupted migration/restart.
  const subscribers = [
    ["stream.online", subscribeToChannelOnline],
    ["stream.offline", subscribeToChannelOffline],
    ["channel.update", subscribeToChannelUpdate],
  ] as const;
  for (const channel of channels) {
    for (const [type, subscribe] of subscribers) {
      if (currentSubscriptions.has(`${type}:${channel.channelId}`)) continue;
      const result = await subscribe(channel.channelId, channel.channelName);
      if (result !== 202 && result !== 409) {
        throw new Error(`Failed to reconcile ${type} subscription for ${channel.channelId}`);
      }
      created++;
    }
  }

  if (TWITCH_EVENT_TRANSPORT === "conduit") {
    const result = await subscribeToShardDisabled();
    if (result !== 202 && result !== 409) {
      throw new Error("Failed to reconcile conduit.shard.disabled subscription");
    }
  }

  log.info("eventsub transport reconciled", { transport: TWITCH_EVENT_TRANSPORT, deleted, created });
  return { deleted, created };
}

/**
 * Subscribes to `conduit.shard.disabled` so a shard Twitch disabled after a
 * dropped WebSocket session is noticed and can be rebound.
 */
export async function subscribeToShardDisabledDetailed(
  conduitId: string = CONDUIT_ID,
  options: SubscriptionActionOptions = {},
  authRetried = false,
): Promise<SubscriptionActionResult> {
  let res: Response;
  try {
    res = await fetch(TWITCH_HELIX + "/helix/eventsub/subscriptions", {
      method: "POST",
      headers: {
        "Client-ID": CLIENT_ID,
        Authorization: `Bearer ${APP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "conduit.shard.disabled",
        version: "1",
        condition: { client_id: CLIENT_ID, conduit_id: conduitId },
        transport: getTransport(),
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("subscription network error", {
      type: "conduit.shard.disabled",
      transport: TWITCH_EVENT_TRANSPORT,
      error_message: message,
    });
    return { status: 0, error: message };
  }

  const data = await res.json().catch(() => ({} as Record<string, any>));
  const created = data?.data?.[0];
  if (res.status === 202) {
    log.info("subscription created", {
      type: "conduit.shard.disabled",
      conduit_id: conduitId,
      transport: TWITCH_EVENT_TRANSPORT,
      subscription_id: created?.id,
      subscription_status: created?.status,
      version: created?.version,
    });
    return { status: 202 };
  }
  if (data?.status === 409 || res.status === 409) {
    log.info("subscription already exists", { type: "conduit.shard.disabled", conduit_id: conduitId, transport: TWITCH_EVENT_TRANSPORT });
    return { status: 409 };
  }
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res);
    const errorMessage = data?.message || "Rate limit exceeded";
    log.warn("eventsub error: rate limit", {
      type: "conduit.shard.disabled",
      transport: TWITCH_EVENT_TRANSPORT,
      retry_after_ms: retryAfterMs,
      error_message: errorMessage,
    });
    if (options.noRetry) {
      return { status: 429, error: errorMessage, retryAfterMs };
    }
    await sleep(retryAfterMs);
    return subscribeToShardDisabledDetailed(conduitId, options, authRetried);
  }
  if (res.status === 401 && !authRetried) {
    await getAppToken();
    return subscribeToShardDisabledDetailed(conduitId, options, true);
  }

  const errorMessage = data?.message || `HTTP ${res.status}`;
  log.error("subscription error", {
    type: "conduit.shard.disabled",
    transport: TWITCH_EVENT_TRANSPORT,
    http_status: res.status,
    error_message: errorMessage,
  });
  return { status: res.status || -1, error: errorMessage };
}

export async function subscribeToShardDisabled(conduitId: string = CONDUIT_ID): Promise<number> {
  const result = await subscribeToShardDisabledDetailed(conduitId);
  return result.status === 202 || result.status === 409 ? result.status : -1;
}

export async function getEventSubList(cursor?: string, retries = 3): Promise<TwitchEventSubSubscription[]> {
  const url = new URL(TWITCH_HELIX + "/helix/eventsub/subscriptions");
  if (cursor) url.searchParams.set("after", cursor);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        "Client-ID": CLIENT_ID,
        Authorization: `Bearer ${APP_TOKEN}`,
      },
    });
  } catch (err) {
    if (retries <= 0) throw new Error("getEventSubList: network error after retries");
    await sleep(10000);
    return getEventSubList(cursor, retries - 1);
  }

  if (res.status === 401) {
    await getAppToken();
    if (retries <= 0) throw new Error("getEventSubList: unauthorized after retries");
    await sleep(10000);
    return getEventSubList(cursor, retries - 1);
  }

  if (res.status !== 200) {
    if (retries <= 0) throw new Error(`getEventSubList: status ${res.status} after retries`);
    await sleep(10000);
    return getEventSubList(cursor, retries - 1);
  }

  const data: TwitchGetEventSubSubscriptionsResponse = await res.json();

  if (data.pagination?.cursor) {
    const nextPage = await getEventSubList(data.pagination.cursor);
    return [...data.data, ...nextPage];
  }

  return data.data;
}

export async function deleteSub(sub: TwitchEventSubSubscription, retries = 3) {
  const url = new URL(TWITCH_HELIX + "/helix/eventsub/subscriptions");
  url.searchParams.set("id", sub.id)
  let res: Response;
  try {
    res = await fetch(url, {
      method: "DELETE",
      headers: {
        "Client-ID": CLIENT_ID,
        Authorization: `Bearer ${APP_TOKEN}`,
      },
    });
  } catch (err) {
    if (retries <= 0) throw new Error("deleteSub: network error after retries");
    await sleep(10000);
    return deleteSub(sub, retries - 1);
  }

  if (res.status === 204) {
    log.info("sub deleted", {
      type: sub.type,
      broadcaster_id: sub.condition.broadcaster_user_id,
      status: res.status,
    })
    return;
  } else if (res.status === 401) {
    log.warn("eventsub error: unauthorized", {
      type: sub.type,
      broadcaster_id: sub.condition.broadcaster_user_id,
      status: res.status,
    } )
    await getAppToken();
    if (retries <= 0) throw new Error("deleteSub: unauthorized after retries");
    await sleep(10000);
    return deleteSub(sub, retries - 1);
  } else if (res.status === 404) {
    return;
  } else {
    log.error("failed to delete sub", {
      type: sub.type,
      broadcaster_id: sub.condition.broadcaster_user_id,
      status: res.status,
    })
    if (retries <= 0) throw new Error(`deleteSub: status ${res.status} after retries`);
    await sleep(10000);
    return deleteSub(sub, retries - 1);
  }
}

export async function deleteSubscriptionByIdDetailed(
  id: string,
  options: SubscriptionActionOptions = {},
  authRetried = false,
): Promise<SubscriptionActionResult> {
  if (!options.noRetry) {
    await deleteSub({ id, type: "unknown", condition: {} } as TwitchEventSubSubscription);
    return { status: 204 };
  }

  const url = new URL(TWITCH_HELIX + "/helix/eventsub/subscriptions");
  url.searchParams.set("id", id);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "DELETE",
      headers: {
        "Client-ID": CLIENT_ID,
        Authorization: `Bearer ${APP_TOKEN}`,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("failed to delete sub (network)", { subscription_id: id, error_message: message });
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
    log.warn("delete sub rate limit", { subscription_id: id, retry_after_ms: retryAfterMs, error_message: errorMessage });
    return { status: 429, error: errorMessage, retryAfterMs };
  }
  if (res.status === 401 && !authRetried) {
    log.warn("delete sub unauthorized, refreshing token", { subscription_id: id });
    await getAppToken();
    return deleteSubscriptionByIdDetailed(id, options, true);
  }

  const errorMessage = data?.message || `HTTP ${res.status}`;
  log.error("failed to delete sub", { subscription_id: id, status: res.status, error_message: errorMessage });
  return { status: res.status || -1, error: errorMessage };
}

export async function deleteSubscriptionById(id: string): Promise<void> {
  await deleteSub({ id, type: "unknown", condition: {} } as TwitchEventSubSubscription);
}

export async function subscribeByType(
  type: "stream.online" | "stream.offline" | "channel.update",
  broadcasterId: number,
  broadcasterName: string,
): Promise<number> {
  if (type === "stream.online") return subscribeToChannelOnline(broadcasterId, broadcasterName);
  if (type === "stream.offline") return subscribeToChannelOffline(broadcasterId, broadcasterName);
  return subscribeToChannelUpdate(broadcasterId, broadcasterName);
}

export async function deleteSubs(subs: TwitchEventSubSubscription[], onProgress?: ProgressCallback) {
  console.log("get subs: " + subs.length)
  for (let i = 0; i < subs.length; i++) {
    await deleteSub(subs[i])
    if (onProgress) {
      onProgress({ current: i + 1, total: subs.length, phase: "Deleting subscriptions" });
    }
  }
}
