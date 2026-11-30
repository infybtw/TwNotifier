import { sleep } from "bun";
import {
  BOT_URL,
  SHARD_COUNT,
  TWITCH_EVENT_TRANSPORT,
  TWITCH_WEBHOOK_PATH,
  TWITCH_WEBHOOK_SECRET,
  TWITCH_WS,
} from "./config";
import { getAppToken } from "./auth";
import { createConduit } from "./conduits";
import { connectWebSocket } from "./shards";
import { connectNats } from "./nats";
import { startHttpServer } from "./http";
import { startSubscriptionRpc } from "./rpc";
import logger from "./logger";

const log = logger.getSubLogger({ name: "startup" });

async function withRetry<T>(
  stepName: string,
  fn: () => Promise<T>,
  retries = 5,
  delayMs = 5_000,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries) throw error;
      log.warn(`Step "${stepName}" failed, retrying...`, {
        error_message: error instanceof Error ? error.message : String(error),
        attempt: attempt + 1,
        retries,
      });
      await sleep(delayMs);
    }
  }
}

async function main(): Promise<void> {
  if (TWITCH_EVENT_TRANSPORT !== "webhook" && TWITCH_EVENT_TRANSPORT !== "conduit") {
    throw new Error("TWITCH_EVENT_TRANSPORT must be 'webhook' or 'conduit'");
  }
  if (TWITCH_EVENT_TRANSPORT === "webhook") {
    if (!TWITCH_WEBHOOK_SECRET) throw new Error("TWITCH_WEBHOOK_SECRET is required when TWITCH_EVENT_TRANSPORT=webhook");
    if (!BOT_URL) throw new Error("BOT_URL is required when TWITCH_EVENT_TRANSPORT=webhook");
  }

  await withRetry("connectNats", () => connectNats());
  await withRetry("getAppToken", () => getAppToken());

  if (TWITCH_EVENT_TRANSPORT === "conduit") {
    await withRetry("createConduit", () => createConduit(SHARD_COUNT));
    // EventSub handshake + shard bind can fail transiently (DNS blip, Twitch
    // 5xx, slow welcome). The runtime reconnect loop starts after first success.
    await withRetry("connectWebSocket", () => connectWebSocket(TWITCH_WS));
  }

  startHttpServer();
  await startSubscriptionRpc();

  log.info("Twitch EventSub service ready", {
    transport: TWITCH_EVENT_TRANSPORT,
    webhook_path: TWITCH_EVENT_TRANSPORT === "webhook" ? TWITCH_WEBHOOK_PATH : null,
    webhook_callback: TWITCH_EVENT_TRANSPORT === "webhook" ? BOT_URL + TWITCH_WEBHOOK_PATH : null,
  });
}

main().catch((error) => {
  log.error("fatal startup error", {
    error_message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exit(1);
});
