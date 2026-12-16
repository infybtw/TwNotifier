import { HTTP_SERVER_PORT } from "./config";
import { botStart } from "./bot/bot";
import { migrateDB } from "./migrate";
import { deleteExpiredWebSessions, getMetricsSnapshot } from "./database/db";
import { registerDbMetricsCollector } from "./metrics";
import { getKickAppToken } from "./kickAPI/auth";
import { startHTTPServer } from "./handlers/http_handler";
import { getAppToken } from "./twitchAPI/auth";
import { notifyAdminsAndExit } from "./bot/bot_sender";
import logger from "./logger";
import { sleep } from "bun";
import { connectNats, ensureConsumer } from "./nats";
import { handleProviderEvent } from "./events/consumer";
import { reconcileKickSubscriptions, reconcileTwitchSubscriptions } from "./provider_subscriptions";

const log = logger.getSubLogger({ name: "startup" });

interface RetryOptions {
  /** Extra attempts after the first failure. */
  retries?: number;
  /** Delay before every retry, in milliseconds. */
  delayMs?: number;
}

async function withRetry<T>(
  stepName: string,
  fn: () => Promise<T>,
  { retries = 1, delayMs = 0 }: RetryOptions = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries) {
        return await notifyAdminsAndExit(stepName, error);
      }
      log.warn(`Step "${stepName}" failed, retrying...`, {
        error_message: error instanceof Error ? error.message : String(error),
        attempt: attempt + 1,
        retries,
      });
      await sleep(delayMs);
    }
  }
}

async function reconcileWithRetry(
  provider: string,
  reconcile: () => Promise<unknown>,
): Promise<void> {
  while (true) {
    try {
      const result = await reconcile();
      log.info(`${provider} subscriptions reconciled`, { result });
      return;
    } catch (error) {
      log.warn(`${provider} subscription reconcile failed, retrying`, {
        error_message: error instanceof Error ? error.message : String(error),
        retry_in_ms: 30_000,
      });
      await sleep(30_000);
    }
  }
}

async function main(): Promise<void> {
  await migrateDB();
  registerDbMetricsCollector(getMetricsSnapshot);
  await deleteExpiredWebSessions(new Date().toISOString());
  await withRetry("connectNats", () => connectNats(), { retries: 10, delayMs: 5_000 });
  await withRetry("botStart", () => botStart());

  // The backend still talks to provider REST APIs for channel resolution,
  // live status and stream previews. EventSub transport itself is delegated.
  await withRetry("getAppToken", () => getAppToken());
  // Kick's token endpoint occasionally fails to resolve with ETIMEOUT on
  // startup, so give it more attempts with a delay between them.
  await withRetry("getKickAppToken", () => getKickAppToken(), { retries: 5, delayMs: 10_000 });

  await withRetry("startHTTPServer", () => startHTTPServer());

  // Start consuming before reconciling so events are not missed while the
  // provider services are still starting.
  await withRetry("ensureEventConsumer", () => ensureConsumer(handleProviderEvent), {
    retries: 5,
    delayMs: 5_000,
  });

  // The provider services may start slightly after the backend. Reconcile in
  // the background and keep retrying: the bot/API should not stay down while a
  // provider API or one of the services is temporarily unavailable.
  void reconcileWithRetry("Twitch", reconcileTwitchSubscriptions);
  void reconcileWithRetry("Kick", reconcileKickSubscriptions);

  console.log("HTTP server port: " + HTTP_SERVER_PORT);
}

main().catch(console.error);
