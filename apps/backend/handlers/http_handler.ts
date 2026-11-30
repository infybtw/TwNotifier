import { Elysia } from 'elysia'
import { CORS_ORIGINS, HTTP_SERVER_PORT, KICK_WEBHOOK_PATH, TWITCH_WEBHOOK_PATH } from '../config';
import { apiRoutes } from '../http/api';
import { corsHeaders } from '../http/cors';
import { logRequestEnd, logRequestStart } from '../http/requestLogger';
import { proxyKickWebhook, proxyTwitchWebhook, type WebhookProxyResult } from '../provider_webhooks';

export async function startHTTPServer() {
  const app = new Elysia()
    .onRequest(logRequestStart)
    .onRequest(({ request, set }) => {
      const headers = corsHeaders(request.headers.get("origin"), CORS_ORIGINS);
      Object.assign(set.headers, headers);

      if (request.method === "OPTIONS" && Object.keys(headers).length > 0) {
        set.status = 204;
        return "";
      }
    })
    .onAfterResponse(logRequestEnd)
    .use(apiRoutes)
    .post(KICK_WEBHOOK_PATH, async ({ request, set }) => {
      const result = await proxyKickWebhook(await request.text(), request.headers);
      set.status = result.status;
      if (result.contentType) set.headers["content-type"] = result.contentType;
      return result.body;
    })
    // The route always exists so a mismatched local env cannot break provider
    // callbacks; the Twitch service returns 404 unless it runs in webhook mode.
    .post(TWITCH_WEBHOOK_PATH, async ({ request, set }) => {
      const result: WebhookProxyResult = await proxyTwitchWebhook(await request.text(), request.headers);
      set.status = result.status;
      set.headers["content-type"] = result.contentType ?? "text/plain";
      return result.body;
    })
    .listen(HTTP_SERVER_PORT)
  console.log("HTTP server started on port " + HTTP_SERVER_PORT)
}
