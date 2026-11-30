import { KICK_HTTP_PORT, KICK_WEBHOOK_PATH } from "./config";
import { handleKickWebhook } from "./webhook";
import logger from "./logger";

const log = logger.getSubLogger({ name: "kick-eventsub:http" });

export function startHttpServer(): void {
  Bun.serve({
    port: KICK_HTTP_PORT,
    async fetch(request) {
      const url = new URL(request.url);

      if (url.pathname === "/health") {
        return Response.json({ ok: true, service: "kick-eventsub" });
      }

      if (url.pathname === KICK_WEBHOOK_PATH) {
        if (request.method !== "POST") {
          return new Response("Method Not Allowed", { status: 405 });
        }
        try {
          const result = await handleKickWebhook({
            rawBody: await request.text(),
            headers: request.headers,
          });
          return Response.json(result.body, { status: result.status });
        } catch (error) {
          log.error("Kick webhook handling failed", {
            error_message: error instanceof Error ? error.message : String(error),
          });
          // Non-2xx makes Kick retry the notification.
          return Response.json({ error: "Internal error" }, { status: 500 });
        }
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  log.info("HTTP server started", { port: KICK_HTTP_PORT, webhook_path: KICK_WEBHOOK_PATH });
}
