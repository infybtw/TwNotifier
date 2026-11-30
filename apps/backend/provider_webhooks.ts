import { requestRpc } from "./nats";

export interface WebhookProxyResult {
  status: number;
  body: string;
  contentType?: string;
}

function headersToObject(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

/**
 * Public webhook endpoints stay on the backend, so the existing Cloudflare
 * Tunnel routes keep working. Provider-specific verification and EventSub
 * bookkeeping are delegated to the owning service over NATS.
 */
export async function proxyTwitchWebhook(rawBody: string, headers: Headers): Promise<WebhookProxyResult> {
  return requestRpc<WebhookProxyResult>("twn.rpc.twitch.webhook.handle", {
    rawBody,
    headers: headersToObject(headers),
  });
}

export async function proxyKickWebhook(rawBody: string, headers: Headers): Promise<WebhookProxyResult> {
  return requestRpc<WebhookProxyResult>("twn.rpc.kick.webhook.handle", {
    rawBody,
    headers: headersToObject(headers),
  });
}
