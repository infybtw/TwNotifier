import { sleep } from "bun"
import { KICK_APP_TOKEN, KICK_API } from "../config"
import logger from "../logger"
import { getKickAppToken } from "./auth"

const log = logger.getSubLogger({ name: "kickAPI:users"})

const STREAM_PREVIEW_INITIAL_DELAY_MS = 5_000;
const STREAM_PREVIEW_RETRY_MS = 5_000;
const STREAM_PREVIEW_MAX_WAIT_MS = 15_000;
const FALLBACK_THUMBNAIL_HEIGHTS = ["1080", "480"] as const;
const KICK_USERS_BATCH_SIZE = 50;


export interface KickOnlineChannel {
  slug: string;
  is_live: boolean;
  stream_title: string;
  viewer_count: number;
  category: { name: string } | null;
  /** Current stream frame, available only while the channel is live. */
  thumbnail?: string;
}

export async function getKickChannelsOnline(usernames: string[]): Promise<KickOnlineChannel[]> {
  if (usernames.length === 0) return [];
  const results = await Promise.all(
    usernames.map(async (username): Promise<KickOnlineChannel | null> => {
      try {
        const res = await getKickChannelByUsername(username);
        const ch = res.data?.[0];
        if (!ch) return null;
        return {
          slug: ch.slug,
          is_live: ch.stream?.is_live ?? false,
          stream_title: ch.stream_title ?? "",
          viewer_count: ch.stream?.viewer_count ?? 0,
          category: ch.stream ? { name: ch.category?.name ?? "" } : null,
          thumbnail: ch.stream?.thumbnail,
        };
      } catch {
        return null;
      }
    }),
  );
  return results.filter((r): r is KickOnlineChannel => r !== null);
}

export async function getKickChannelByUsername(username: string, attempt = 0): Promise<KickChannelResponse> {
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 2_000;

  const url = new URL(`${KICK_API}/public/v1/channels`)
  url.searchParams.set("slug", username)

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${KICK_APP_TOKEN}`
    }
  })

  const data: KickChannelResponse = await res.json()

  if (res.status === 200) {
    return data;
  }

  // Bad request / not found: the slug is invalid or no such channel exists.
  // Do not retry, otherwise a malformed name causes an endless request loop.
  if (res.status === 400 || res.status === 404) {
    log.info("channel not found", { status: res.status, username });
    return { data: [], message: data?.message ?? "not found" };
  }

  if (attempt >= MAX_ATTEMPTS) {
    log.error("request failed, giving up", { status: res.status, username, attempt });
    return { data: [], message: data?.message ?? "request failed" };
  }

  if (res.status === 401) {
    log.warn("request failed: unauthorized", { status: res.status, username, attempt });
    await getKickAppToken();
  } else {
    log.warn("request failed, retrying", { status: res.status, username, attempt });
  }

  await sleep(RETRY_DELAY_MS);
  return getKickChannelByUsername(username, attempt + 1);
}

async function fetchKickUsersChunk(
  ids: number[],
  attempt = 0,
  retryDelayMs = 2_000,
): Promise<KickUser[]> {
  const MAX_ATTEMPTS = 3;

  const url = new URL(`${KICK_API}/public/v1/users`);
  for (const id of ids) {
    url.searchParams.append("id", String(id));
  }

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${KICK_APP_TOKEN}`,
    },
  });

  if (res.status === 200) {
    const data: KickUsersResponse = await res.json();
    return Array.isArray(data?.data) ? data.data : [];
  }

  if (res.status === 400 || res.status === 404) {
    log.info("kick users not found", { status: res.status, count: ids.length });
    return [];
  }

  if (attempt >= MAX_ATTEMPTS) {
    log.error("kick users request failed, giving up", { status: res.status, count: ids.length, attempt });
    throw new Error(`Kick users request failed with HTTP ${res.status}`);
  }

  if (res.status === 401) {
    log.warn("kick users request failed: unauthorized", { status: res.status, attempt });
    await getKickAppToken();
  } else {
    log.warn("kick users request failed, retrying", { status: res.status, attempt });
  }

  if (retryDelayMs > 0) {
    await sleep(retryDelayMs);
  }
  return fetchKickUsersChunk(ids, attempt + 1, retryDelayMs);
}

export async function getKickUsersByIds(
  ids: number[],
  options?: { retryDelayMs?: number },
): Promise<KickUser[]> {
  if (ids.length === 0) return [];
  const unique = Array.from(new Set(ids));
  const users: KickUser[] = [];
  const retryDelayMs = options?.retryDelayMs ?? 2_000;

  for (let i = 0; i < unique.length; i += KICK_USERS_BATCH_SIZE) {
    const chunk = unique.slice(i, i + KICK_USERS_BATCH_SIZE);
    const batch = await fetchKickUsersChunk(chunk, 0, retryDelayMs);
    users.push(...batch);
  }

  return users;
}

/**
 * Kick rejects unknown query parameters on its thumbnail endpoint with HTTP
 * 400, so the URL must be passed through unchanged. Telegram cache busting is
 * handled by uploading the fetched image instead of sending the URL itself.
 */
export function getKickStreamPreviewUrl(thumbnailUrl: string): string {
  return new URL(thumbnailUrl).toString();
}

export interface KickPreviewWaitOptions {
  initialDelayMs?: number;
  retryMs?: number;
  maxWaitMs?: number;
}

/**
 * Builds valid Kick thumbnail URL variants. Cloudflare caches HTTP 404 on
 * `?height=720` for longer than our wait window, so rotating valid heights lets
 * subsequent probes bypass a cached 404 once Kick's origin has a frame ready.
 */
function getKickStreamPreviewCandidates(thumbnailUrl: string): string[] {
  const primary = getKickStreamPreviewUrl(thumbnailUrl);
  const candidates = [primary];

  try {
    const parsed = new URL(primary);
    const currentHeight = parsed.searchParams.get("height");
    if (currentHeight !== null) {
      for (const height of FALLBACK_THUMBNAIL_HEIGHTS) {
        if (height === currentHeight) continue;
        const variant = new URL(primary);
        variant.searchParams.set("height", height);
        candidates.push(variant.toString());
      }
      const bare = new URL(primary);
      bare.searchParams.delete("height");
      candidates.push(bare.toString());
    }
  } catch {
    // Keep the primary URL only.
  }

  return candidates;
}

/**
 * Single-shot check for a currently live Kick stream preview (used by delayed
 * preview refreshes after a placeholder was sent).
 */
export async function fetchAvailableKickStreamPreview(channelName: string): Promise<string | null> {
  try {
    const channel = (await getKickChannelByUsername(channelName)).data?.[0];
    const stream = channel?.stream;
    if (!stream?.is_live || !stream.thumbnail) return null;

    for (const candidate of getKickStreamPreviewCandidates(stream.thumbnail)) {
      const response = await fetch(candidate, {
        method: "HEAD",
        cache: "no-store",
      });
      if (response.ok) return candidate;
    }
    return null;
  } catch (error) {
    log.warn("failed to fetch stream preview", { channel_name: channelName, error });
    return null;
  }
}

/** Waits briefly (5-15s) for Kick to generate a preview, unless the stream ends first. */
export async function waitForKickStreamPreview(
  channelName: string,
  options?: KickPreviewWaitOptions,
): Promise<string | null> {
  const initialDelayMs = options?.initialDelayMs ?? STREAM_PREVIEW_INITIAL_DELAY_MS;
  const retryMs = options?.retryMs ?? STREAM_PREVIEW_RETRY_MS;
  const maxWaitMs = options?.maxWaitMs ?? STREAM_PREVIEW_MAX_WAIT_MS;
  const deadline = Date.now() + maxWaitMs;
  let lastFailure = "preview is not available yet";
  let sawLive = false;
  let probeIndex = 0;

  if (initialDelayMs > 0) {
    await sleep(Math.min(initialDelayMs, maxWaitMs));
  }

  while (true) {
    try {
      const channel = (await getKickChannelByUsername(channelName)).data?.[0];
      const stream = channel?.stream;

      if (stream?.is_live) {
        sawLive = true;
        if (stream.thumbnail) {
          const candidates = getKickStreamPreviewCandidates(stream.thumbnail);
          const candidate = candidates[probeIndex % candidates.length]!;
          probeIndex += 1;
          const response = await fetch(candidate, {
            method: "HEAD",
            cache: "no-store",
          });
          if (response.ok) return candidate;
          lastFailure = `HTTP ${response.status}`;
        } else {
          lastFailure = "thumbnail is missing";
        }
      } else if (sawLive) {
        log.info("stream ended before preview became available", { channel_name: channelName });
        return null;
      } else {
        // Kick's REST API can briefly lag behind livestream.status.updated.
        lastFailure = "stream is not live in API yet";
      }
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
      log.warn("failed to fetch stream while waiting for preview", { channel_name: channelName, error });
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      log.warn("stream preview unavailable, falling back to placeholder", {
        channel_name: channelName,
        reason: lastFailure,
      });
      return null;
    }

    await sleep(Math.min(retryMs, remainingMs));
  }
}
