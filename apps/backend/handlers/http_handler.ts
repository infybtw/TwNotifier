import { Elysia } from 'elysia'
import { CORS_ORIGINS, HTTP_SERVER_PORT } from '../config';
import { apiRoutes } from '../http/api';
import { corsHeaders } from '../http/cors';
import { logRequestEnd, logRequestStart } from '../http/requestLogger';
import { metricsResponse } from '../metrics';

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
    .get("/health", () => ({ ok: true, service: "backend" }))
    .get("/metrics", () => metricsResponse())
    .use(apiRoutes)
    .listen(HTTP_SERVER_PORT)
  console.log("HTTP server started on port " + HTTP_SERVER_PORT)
}
