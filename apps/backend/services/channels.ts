import { getKickChannelByUsername, getKickUsersByIds } from "../kickAPI/users";
import { getUserByLogin, getUserById, getUsersByIds } from "../twitchAPI/users";
import type { Platform } from "../database/schema";
import { parseChannelInput } from "../utils/urlParser";
import { ServiceError } from "./errors";
import { liveKey, type LiveTarget } from "./online";
import logger from "../logger";

const log = logger.getSubLogger({ name: "services:channels" });

const AVATAR_CACHE_TTL_MS = 60 * 60 * 1000;
const avatarCache = new Map<string, { at: number; url: string | null }>();

function readAvatarCache(key: string): string | null | undefined {
  const entry = avatarCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > AVATAR_CACHE_TTL_MS) {
    avatarCache.delete(key);
    return undefined;
  }
  return entry.url;
}

function writeAvatarCache(platform: Platform, channelId: number, url: string | null): void {
  avatarCache.set(liveKey(platform, channelId), { at: Date.now(), url });
}

export interface ResolvedChannel {
  platform: Platform;
  channelId: number;
  /** Canonical lower-cased login/slug used for lookups and links. */
  login: string;
  /** Human readable display name. */
  displayName: string;
  /** Channel profile picture, when the provider exposes one. */
  avatarUrl: string | null;
}

export interface ResolveResult {
  /** Platform implied by a provider URL, or null for a bare username. */
  platformHint: Platform | null;
  username: string;
  channels: ResolvedChannel[];
  /** Platforms whose API could not be reached during resolution. */
  unavailablePlatforms: Platform[];
}

async function resolveTwitch(login: string): Promise<ResolvedChannel | null> {
  const user = await getUserByLogin(login);
  if (!user) return null;
  return {
    platform: "twitch",
    channelId: Number(user.id),
    login: user.login.toLowerCase(),
    displayName: user.display_name,
    avatarUrl: user.profile_image_url || null,
  };
}

async function resolveKick(login: string): Promise<ResolvedChannel | null> {
  const response = await getKickChannelByUsername(login);
  const channel = response.data?.[0];
  if (!channel) return null;
  const channelId = Number(channel.broadcaster_user_id);
  const normalizedLogin = channel.slug.toLowerCase();
  const avatarUrl = await getChannelAvatarUrl("kick", channelId, normalizedLogin);
  return {
    platform: "kick",
    channelId,
    login: normalizedLogin,
    displayName: channel.slug,
    avatarUrl,
  };
}

/**
 * Resolves a username or provider URL into all matching channels. A provider
 * URL narrows the search to that platform. Errors from an individual provider
 * are reported per platform instead of failing the whole lookup.
 */
export async function resolveChannelCandidates(input: string): Promise<ResolveResult | null> {
  const parsed = parseChannelInput(input);
  if (!parsed) return null;

  const platforms: Platform[] = parsed.platform
    ? [parsed.platform]
    : ["twitch", "kick"];

  const channels: ResolvedChannel[] = [];
  const unavailablePlatforms: Platform[] = [];

  await Promise.all(platforms.map(async (platform) => {
    try {
      const channel = platform === "twitch"
        ? await resolveTwitch(parsed.username)
        : await resolveKick(parsed.username);
      if (channel) channels.push(channel);
    } catch (error) {
      log.warn("channel resolution failed for provider", { platform, username: parsed.username, error });
      unavailablePlatforms.push(platform);
    }
  }));

  channels.sort((a, b) => (a.platform === b.platform ? a.channelId - b.channelId : a.platform.localeCompare(b.platform)));

  return {
    platformHint: parsed.platform,
    username: parsed.username,
    channels,
    unavailablePlatforms,
  };
}

/**
 * Batches best-effort avatar lookups across Twitch and Kick with a 1-hour
 * in-memory cache. Never throws: provider failures yield null for affected
 * channels without caching the failure.
 */
export async function getChannelAvatarUrls(
  targets: LiveTarget[],
): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  const pending: LiveTarget[] = [];

  for (const target of targets) {
    const key = liveKey(target.platform, target.channelId);
    const cached = readAvatarCache(key);
    if (cached !== undefined) {
      result[key] = cached;
    } else {
      pending.push(target);
    }
  }

  const twitchTargets = pending.filter((t) => t.platform === "twitch");
  const kickTargets = pending.filter((t) => t.platform === "kick");

  await Promise.all([
    (async () => {
      if (twitchTargets.length === 0) return;
      try {
        const users = await getUsersByIds(twitchTargets.map((t) => t.channelId));
        const byId = new Map(users.map((u) => [Number(u.id), u.profile_image_url || null]));
        for (const target of twitchTargets) {
          const url = byId.get(target.channelId) ?? null;
          result[liveKey(target.platform, target.channelId)] = url;
          writeAvatarCache(target.platform, target.channelId, url);
        }
      } catch (error) {
        log.warn("twitch batch avatar lookup failed", { error });
        for (const target of twitchTargets) {
          result[liveKey(target.platform, target.channelId)] = null;
        }
      }
    })(),
    (async () => {
      if (kickTargets.length === 0) return;
      try {
        const users = await getKickUsersByIds(kickTargets.map((t) => t.channelId));
        const byId = new Map(users.map((u) => [Number(u.user_id), u.profile_picture || null]));
        for (const target of kickTargets) {
          const url = byId.get(target.channelId) ?? null;
          result[liveKey(target.platform, target.channelId)] = url;
          writeAvatarCache(target.platform, target.channelId, url);
        }
      } catch (error) {
        log.warn("kick batch avatar lookup failed", { error });
        for (const target of kickTargets) {
          result[liveKey(target.platform, target.channelId)] = null;
        }
      }
    })(),
  ]);

  return result;
}

/**
 * Best-effort avatar lookup for an already-known channel. Never throws: a
 * provider hiccup simply yields no avatar.
 */
export async function getChannelAvatarUrl(
  platform: Platform,
  channelId: number,
  login: string,
): Promise<string | null> {
  const key = liveKey(platform, channelId);
  const avatars = await getChannelAvatarUrls([{ platform, channelId, login }]);
  return avatars[key] ?? null;
}

/**
 * Server-side verification for add-follow requests. The client supplies a
 * channel id (and a login for Kick, which has no by-id lookup); the provider is
 * always consulted so a forged id cannot create a follow.
 */
export async function verifyChannelById(
  platform: Platform,
  channelIdRaw: string | number,
  loginRaw?: string | null,
): Promise<ResolvedChannel> {
  const channelId = Number(channelIdRaw);
  if (!Number.isSafeInteger(channelId) || channelId <= 0) {
    throw new ServiceError("INVALID_INPUT", "Invalid channel id");
  }

  if (platform === "twitch") {
    let user;
    try {
      user = await getUserById(channelId);
    } catch (error) {
      logger.getSubLogger({ name: "services:channels" }).warn("twitch verification failed", { error });
      throw new ServiceError("PROVIDER_UNAVAILABLE", "Twitch is unavailable");
    }
    if (!user) {
      throw new ServiceError("CHANNEL_NOT_FOUND", "Channel not found");
    }
    if (loginRaw && loginRaw.toLowerCase() !== user.login.toLowerCase()) {
      throw new ServiceError("INVALID_INPUT", "Channel id does not match the login");
    }
    return {
      platform: "twitch",
      channelId,
      login: user.login.toLowerCase(),
      displayName: user.display_name,
      avatarUrl: user.profile_image_url || null,
    };
  }

  if (!loginRaw) {
    throw new ServiceError("INVALID_INPUT", "login is required for kick channels");
  }

  let response;
  try {
    response = await getKickChannelByUsername(loginRaw);
  } catch (error) {
    logger.getSubLogger({ name: "services:channels" }).warn("kick verification failed", { error });
    throw new ServiceError("PROVIDER_UNAVAILABLE", "Kick is unavailable");
  }
  const channel = response.data?.[0];
  if (!channel || Number(channel.broadcaster_user_id) !== channelId) {
    throw new ServiceError("CHANNEL_NOT_FOUND", "Channel not found");
  }
  const normalizedLogin = channel.slug.toLowerCase();
  const avatarUrl = await getChannelAvatarUrl("kick", channelId, normalizedLogin);
  return {
    platform: "kick",
    channelId,
    login: normalizedLogin,
    displayName: channel.slug,
    avatarUrl,
  };
}
