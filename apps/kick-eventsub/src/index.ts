import { sleep } from "bun";
import { getKickAppToken } from "./auth";
import { connectNats } from "./nats";
import { startHttpServer } from "./http";
import { startSubscriptionRpc } from "./rpc";
import logger from "./logger";

const log = logger.getSubLogger({ name: "startup" });

async function withRetry<T>(
  stepName: string,
  fn: () => Promise<T>,
  retries = 5,
  delayMs = 10_000,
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
  await withRetry("connectNats", () => connectNats());
  // Kick's token endpoint occasionally fails with ETIMEOUT on startup.
  await withRetry("getKickAppToken", () => getKickAppToken());

  startHttpServer();
  await startSubscriptionRpc();

  log.info("Kick EventSub service ready");
}

main().catch((error) => {
  log.error("fatal startup error", {
    error_message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exit(1);
});
