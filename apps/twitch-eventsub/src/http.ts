import { TWITCH_EVENT_TRANSPORT, TWITCH_HTTP_PORT, TWITCH_WEBHOOK_PATH } from "./config";
import logger from "./logger";
import { metricsResponse } from "./metrics";
import { handleTwitchWebhook } from "./webhook";

const log = logger.getSubLogger({ name: "twitch-eventsub:http" });

export function startHttpServer(): void {
  Bun.serve({
    port: TWITCH_HTTP_PORT,
    async fetch(request) {
      const path = new URL(request.url).pathname;

      if (request.method === "GET" && path === "/health") {
        return Response.json({
          ok: true,
          service: "twitch-eventsub",
          transport: TWITCH_EVENT_TRANSPORT,
        });
      }

      if (request.method === "GET" && path === "/metrics") {
        return metricsResponse();
      }

      if (TWITCH_EVENT_TRANSPORT === "webhook" && path === TWITCH_WEBHOOK_PATH) {
        if (request.method !== "POST") {
          return new Response("Method Not Allowed", { status: 405 });
        }
        try {
          const result = await handleTwitchWebhook({
            rawBody: await request.text(),
            headers: request.headers,
          });
          return new Response(result.body, {
            status: result.status,
            headers: { "content-type": "text/plain" },
          });
        } catch (error) {
          log.error("Twitch webhook handling failed", {
            error_message: error instanceof Error ? error.message : String(error),
          });
          // Non-2xx makes Twitch retry the notification.
          return new Response("Internal error", { status: 500 });
        }
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  log.info("webhook HTTP server started", {
    port: TWITCH_HTTP_PORT,
    webhook_mode: TWITCH_EVENT_TRANSPORT === "webhook",
  });
}
