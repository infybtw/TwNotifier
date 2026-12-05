import { sleep } from "bun"
import { KICK_APP_TOKEN, KICK_API } from "../config"
import logger from "../logger"
import { getKickAppToken } from "./auth"

const log = logger.getSubLogger({ name: "kickAPI:users"})

const STREAM_PREVIEW_RETRY_MS = 5_000;
const STREAM_PREVIEW_MAX_WAIT_MS = 60_000;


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

/**
 * Kick rejects unknown query parameters on its thumbnail endpoint with HTTP
 * 400, so the URL must be passed through unchanged. Telegram cache busting is
 * handled by uploading the fetched image instead of sending the URL itself.
 */
export function getKickStreamPreviewUrl(thumbnailUrl: string): string {
  return new URL(thumbnailUrl).toString();
}

/** Waits for Kick to generate a preview, unless the stream has ended first. */
export async function waitForKickStreamPreview(channelName: string): Promise<string | null> {
  const deadline = Date.now() + STREAM_PREVIEW_MAX_WAIT_MS;
  let lastFailure = "preview is not available yet";

  while (true) {
    try {
      const channel = (await getKickChannelByUsername(channelName)).data?.[0];
      const stream = channel?.stream;

      if (!stream?.is_live) {
        log.info("stream ended before preview became available", { channel_name: channelName });
        return null;
      }

      if (stream.thumbnail) {
        const response = await fetch(getKickStreamPreviewUrl(stream.thumbnail), {
          method: "HEAD",
          cache: "no-store",
        });
        if (response.ok) return stream.thumbnail;
        lastFailure = `HTTP ${response.status}`;
      } else {
        lastFailure = "thumbnail is missing";
      }
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
      log.warn("failed to fetch stream while waiting for preview", { channel_name: channelName, error });
    }

    if (Date.now() >= deadline) {
      log.warn("stream preview unavailable, sending notification without it", {
        channel_name: channelName,
        reason: lastFailure,
      });
      return null;
    }

    await sleep(STREAM_PREVIEW_RETRY_MS);
  }
}
