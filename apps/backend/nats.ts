import { nanos, type NatsConnection } from "@nats-io/nats-core";
import {
  AckPolicy,
  DeliverPolicy,
  ReplayPolicy,
  RetentionPolicy,
  StorageType,
  jetstream as createJetStream,
  jetstreamManager as createJetStreamManager,
  type JetStreamClient,
  type JetStreamManager,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { NATS_CONSUMER, NATS_EVENTS_STREAM, NATS_RPC_TIMEOUT_MS, NATS_URL } from "./config";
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

/** Subject namespace shared by the backend and the provider EventSub services. */
export const EVENTS_SUBJECT_PREFIX = "twn.events";
export const RPC_SUBJECT_PREFIX = "twn.rpc";

export interface RpcError {
  message: string;
  code?: string;
}

export type RpcReply<T> = { ok: true; data: T } | { ok: false; error: RpcError };

let connection: NatsConnection | undefined;
let jetstream: JetStreamClient | undefined;
let jetstreamManager: JetStreamManager | undefined;

export function natsConnection(): NatsConnection {
  if (!connection) {
    throw new Error("NATS is not connected");
  }
  return connection;
}

export async function connectNats(): Promise<void> {
  if (connection) return;

  connection = await connect({
    servers: NATS_URL,
    name: "twn-backend",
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
    // Another service may have created it between the info check and add.
    if (error instanceof Error && /already in use|exists/i.test(error.message)) return;
    throw error;
  }
}

/**
 * Request a provider subscription operation from a JetStream-backed service.
 * Core NATS request/reply is used because these calls are short and must fail
 * fast instead of piling up while an EventSub service is offline.
 */
export async function requestRpc<T>(
  subject: string,
  payload: unknown = {},
  timeout = NATS_RPC_TIMEOUT_MS,
): Promise<T> {
  if (!connection) throw new Error("NATS is not connected");

  const response = await connection.request(subject, encode(payload), { timeout });
  const reply = decode<RpcReply<T>>(response.data);

  if (!reply || typeof reply !== "object" || !("ok" in reply)) {
    throw new Error(`Invalid RPC reply from ${subject}`);
  }
  if (!reply.ok) {
    throw new Error(reply.error?.message || `RPC ${subject} failed`);
  }
  return reply.data;
}

/** Publish an event to JetStream. The caller supplies the dedupe message id. */
export async function publishEvent(subject: string, payload: unknown, messageId: string): Promise<void> {
  if (!jetstream) throw new Error("JetStream is not ready");
  await jetstream.publish(subject, encode(payload), { msgID: messageId });
}

export async function ensureConsumer(handler: (subject: string, payload: unknown) => Promise<void>): Promise<void> {
  if (!jetstreamManager || !jetstream) throw new Error("JetStream is not ready");

  try {
    await jetstreamManager.consumers.info(NATS_EVENTS_STREAM, NATS_CONSUMER);
  } catch {
    await jetstreamManager.consumers.add(NATS_EVENTS_STREAM, {
      durable_name: NATS_CONSUMER,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      replay_policy: ReplayPolicy.Instant,
      ack_wait: nanos(5 * 60 * 1_000),
      max_deliver: 10,
    });
    log.info("JetStream consumer created", { stream: NATS_EVENTS_STREAM, consumer: NATS_CONSUMER });
  }

  const consumer = await jetstream.consumers.get(NATS_EVENTS_STREAM, NATS_CONSUMER);
  const messages = await consumer.consume({ max_messages: 8 });

  log.info("consuming provider events", { stream: NATS_EVENTS_STREAM, consumer: NATS_CONSUMER });

  void (async () => {
    for await (const message of messages) {
      const subject = message.subject;
      let payload: unknown;
      try {
        payload = decode(message.data);
      } catch (error) {
        log.error("dropping malformed event", {
          subject,
          error_message: error instanceof Error ? error.message : String(error),
        });
        message.term();
        continue;
      }

      log.info("event received from NATS", {
        subject,
        stream: NATS_EVENTS_STREAM,
        consumer: NATS_CONSUMER,
        sequence: message.seq,
        redelivered: message.redelivered,
        delivery_count: message.info.deliveryCount,
        bytes: message.data.length,
      });

      try {
        await handler(subject, payload);
        message.ack();
      } catch (error) {
        log.error("event handling failed, scheduling redelivery", {
          subject,
          error_message: error instanceof Error ? error.message : String(error),
          redelivered: message.redelivered,
          delivery_count: message.info?.deliveryCount,
        });
        message.nak(10_000);
      }
    }
  })();
}
