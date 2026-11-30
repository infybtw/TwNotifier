import { nanos, type NatsConnection } from "@nats-io/nats-core";
import {
  RetentionPolicy,
  StorageType,
  jetstream as createJetStream,
  jetstreamManager as createJetStreamManager,
  type JetStreamClient,
  type JetStreamManager,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { NATS_EVENTS_STREAM, NATS_URL } from "./config";
import logger from "./logger";

const log = logger.getSubLogger({ name: "nats" });
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encode(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

function decode<T = unknown>(value: Uint8Array): T {
  return JSON.parse(decoder.decode(value)) as T;
}

export const EVENTS_SUBJECT_PREFIX = "twn.events";
export const RPC_SUBJECT_PREFIX = "twn.rpc";

export interface RpcReply<T> {
  ok: boolean;
  data?: T;
  error?: { message: string; code?: string };
}

let connection: NatsConnection | undefined;
let jetstream: JetStreamClient | undefined;
let jetstreamManager: JetStreamManager | undefined;

export function natsConnection(): NatsConnection {
  if (!connection) throw new Error("NATS is not connected");
  return connection;
}

export async function connectNats(): Promise<void> {
  if (connection) return;

  connection = await connect({
    servers: NATS_URL,
    name: "twitch-eventsub",
    reconnect: true,
    maxReconnectAttempts: -1,
    reconnectTimeWait: 2_000,
  });
  jetstream = createJetStream(connection);
  jetstreamManager = await createJetStreamManager(connection);

  void (async () => {
    for await (const status of connection!.status()) {
      log.info("NATS status", { type: status.type, data: "data" in status ? status.data : undefined });
    }
  })();

  await ensureEventStream();
  log.info("connected to NATS", { url: NATS_URL, stream: NATS_EVENTS_STREAM });
}

async function ensureEventStream(): Promise<void> {
  if (!jetstreamManager) throw new Error("JetStream manager is not ready");

  try {
    await jetstreamManager.streams.info(NATS_EVENTS_STREAM);
    return;
  } catch {
    // The stream does not exist yet; create it below.
  }

  try {
    await jetstreamManager.streams.add({
      name: NATS_EVENTS_STREAM,
      subjects: [`${EVENTS_SUBJECT_PREFIX}.>`],
      storage: StorageType.File,
      retention: RetentionPolicy.Limits,
      max_age: nanos(7 * 24 * 60 * 60 * 1_000),
      duplicate_window: nanos(10 * 60 * 1_000),
    });
    log.info("JetStream stream created", { stream: NATS_EVENTS_STREAM });
  } catch (error) {
    if (error instanceof Error && /already in use|exists/i.test(error.message)) return;
    throw error;
  }
}

/** Publish to the shared JetStream event stream. */
export async function publishEvent(
  subject: string,
  payload: unknown,
  messageId: string,
  context: Record<string, unknown> = {},
): Promise<void> {
  if (!jetstream) throw new Error("JetStream is not ready");
  const data = encode(payload);
  const ack = await jetstream.publish(subject, data, { msgID: messageId });
  log.info("event published to NATS", {
    ...context,
    subject,
    message_id: messageId,
    stream: ack.stream,
    sequence: ack.seq,
    duplicate: ack.duplicate,
    bytes: data.length,
  });
}

export type RpcHandler = (payload: any) => Promise<unknown>;

/** Serves `prefix.<action>` request/reply handlers on core NATS. */
export async function serveRpc(prefix: string, handlers: Record<string, RpcHandler>): Promise<void> {
  if (!connection) throw new Error("NATS is not connected");

  const queue = `queue-${prefix.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const subscription = connection.subscribe(`${prefix}.>`, { queue });
  log.info("RPC handlers registered", { prefix, actions: Object.keys(handlers) });

  void (async () => {
    for await (const message of subscription) {
      const action = message.subject.slice(prefix.length + 1);
      const handler = handlers[action];
      if (!handler) {
        message.respond(encode({ ok: false, error: { message: `Unknown RPC action: ${action}` } }));
        continue;
      }

      void (async () => {
        try {
          const payload = message.data.length > 0 ? decode(message.data) : {};
          const data = await handler(payload);
          message.respond(encode({ ok: true, data }));
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          log.error("RPC handler failed", { action, error_message: errorMessage });
          message.respond(encode({ ok: false, error: { message: errorMessage } }));
        }
      })();
    }
  })();
}
