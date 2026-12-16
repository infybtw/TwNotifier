import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  Summary,
  collectDefaultMetrics,
} from "@prometheus-io/client";

export { Counter, Gauge, Histogram, Registry, Summary };

export interface ServiceMetricsContext {
  registry: Registry;
  render: () => Promise<{ body: string; contentType: string }>;
  response: () => Promise<Response>;
}

/**
 * Creates an isolated Prometheus registry for a service with a fixed `service`
 * label and standard runtime/process metrics (CPU, memory, event loop lag).
 */
export function createServiceMetrics(serviceName: string): ServiceMetricsContext {
  const registry = new Registry();
  registry.setDefaultLabels({ service: serviceName });
  collectDefaultMetrics({ register: registry });

  async function render(): Promise<{ body: string; contentType: string }> {
    const body = await registry.metrics();
    return {
      body,
      contentType: registry.contentType,
    };
  }

  async function response(): Promise<Response> {
    const { body, contentType } = await render();
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": contentType,
        "cache-control": "no-store",
      },
    });
  }

  return { registry, render, response };
}
