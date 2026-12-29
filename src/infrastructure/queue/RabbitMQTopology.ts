// src/infrastructure/queue/RabbitMQTopology.ts
// Topologia RabbitMQ v2.0.0: decompiler.exchange + decompiler.dlx + 7 colas durables (prefetch=1).

import amqp from 'amqplib';
import type { Channel, ChannelModel, ConsumeMessage, GetMessage, Message } from 'amqplib';
import { RABBITMQ_TOPOLOGY } from '../../config/models.ts';
import type { DlqMessage } from '../../domain/types.ts';

export type QueueKey = keyof typeof RABBITMQ_TOPOLOGY.queues;
export type QueueName = (typeof RABBITMQ_TOPOLOGY.queues)[QueueKey]['name'];
export type RoutingKey = (typeof RABBITMQ_TOPOLOGY.queues)[QueueKey]['routingKey'];

export interface RabbitMQConfig {
  url: string;
  heartbeatSec?: number;
  maxRetries?: number;
}

const ROUTING_KEY_BY_QUEUE: Record<string, RoutingKey> = {
  [RABBITMQ_TOPOLOGY.queues.embed.name]: RABBITMQ_TOPOLOGY.queues.embed.routingKey,
  [RABBITMQ_TOPOLOGY.queues.triage.name]: RABBITMQ_TOPOLOGY.queues.triage.routingKey,
  [RABBITMQ_TOPOLOGY.queues.extractFast.name]: RABBITMQ_TOPOLOGY.queues.extractFast.routingKey,
  [RABBITMQ_TOPOLOGY.queues.visionOcr.name]: RABBITMQ_TOPOLOGY.queues.visionOcr.routingKey,
  [RABBITMQ_TOPOLOGY.queues.docsArchitect.name]: RABBITMQ_TOPOLOGY.queues.docsArchitect.routingKey,
  [RABBITMQ_TOPOLOGY.queues.reconstructNightly.name]:
    RABBITMQ_TOPOLOGY.queues.reconstructNightly.routingKey,
  [RABBITMQ_TOPOLOGY.queues.dlq.name]: RABBITMQ_TOPOLOGY.queues.dlq.routingKey,
};

export function readRetryCount(headers: Record<string, unknown> | undefined): number {
  const raw = headers?.['x-retry-count'];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

export class RabbitMQTopology {
  private connection: ChannelModel | null = null;
  private channel: Channel | null = null;
  private readonly url: string;
  private readonly heartbeatSec: number;
  private readonly maxRetries: number;

  constructor(config: RabbitMQConfig) {
    this.url = config.url;
    this.heartbeatSec = config.heartbeatSec ?? 60;
    this.maxRetries = config.maxRetries ?? RABBITMQ_TOPOLOGY.maxRetries;
  }

  async connect(): Promise<void> {
    if (this.channel) return;

    const sep = this.url.includes('?') ? '&' : '?';
    this.connection = await amqp.connect(`${this.url}${sep}heartbeat=${this.heartbeatSec}`);
    this.channel = await this.connection.createChannel();
    await this.assertTopology();
  }

  /**
   * Declara exchange principal, DLX y las 7 colas durables con DLX configurado.
   */
  async assertTopology(): Promise<void> {
    const ch = this.requireChannel();

    await ch.assertExchange(RABBITMQ_TOPOLOGY.exchange, RABBITMQ_TOPOLOGY.exchangeType, {
      durable: true,
    });
    await ch.assertExchange(RABBITMQ_TOPOLOGY.dlx, RABBITMQ_TOPOLOGY.dlxType, {
      durable: true,
    });

    // Cola muerta
    const dlq = RABBITMQ_TOPOLOGY.queues.dlq;
    await ch.assertQueue(dlq.name, { durable: true });
    await ch.bindQueue(dlq.name, RABBITMQ_TOPOLOGY.dlx, dlq.routingKey);

    // 6 colas de trabajo con DLX -> decompiler.dlx / task.dead
    const workQueues = [
      RABBITMQ_TOPOLOGY.queues.embed,
      RABBITMQ_TOPOLOGY.queues.triage,
      RABBITMQ_TOPOLOGY.queues.extractFast,
      RABBITMQ_TOPOLOGY.queues.visionOcr,
      RABBITMQ_TOPOLOGY.queues.docsArchitect,
      RABBITMQ_TOPOLOGY.queues.reconstructNightly,
    ];

    for (const q of workQueues) {
      await ch.assertQueue(q.name, {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': RABBITMQ_TOPOLOGY.dlx,
          'x-dead-letter-routing-key': dlq.routingKey,
        },
      });
      await ch.bindQueue(q.name, RABBITMQ_TOPOLOGY.exchange, q.routingKey);
    }
  }

  async publish<T extends object>(
    routingKey: RoutingKey,
    payload: T,
    headers?: Record<string, unknown>
  ): Promise<void> {
    const ch = await this.ensureChannel();
    const buffer = Buffer.from(JSON.stringify(payload), 'utf-8');
    const published = ch.publish(RABBITMQ_TOPOLOGY.exchange, routingKey, buffer, {
      persistent: true,
      contentType: 'application/json',
      headers: {
        'x-retry-count': 0,
        ...(headers ?? {}),
      },
    });
    if (!published) {
      await new Promise<void>((resolve) => {
        ch.once('drain', resolve);
      });
    }
  }

  async publishToDlq(dlqMessage: DlqMessage): Promise<void> {
    const ch = await this.ensureChannel();
    const buffer = Buffer.from(JSON.stringify(dlqMessage), 'utf-8');
    ch.publish(RABBITMQ_TOPOLOGY.dlx, RABBITMQ_TOPOLOGY.queues.dlq.routingKey, buffer, {
      persistent: true,
      contentType: 'application/json',
      headers: {
        'x-retry-count': dlqMessage.retryCount,
        'x-original-queue': dlqMessage.originalQueue,
        'x-error-reason': dlqMessage.errorReason.slice(0, 500),
        'x-failed-at': dlqMessage.failedAt,
      },
    });
  }

  /**
   * Consume en serie (`prefetch: 1`) con control de `x-retry-count` (max 2 antes de `q.dlq`).
   */
  async consumeSequential<T>(
    queueName: QueueName,
    handler: (payload: T, msg: ConsumeMessage) => Promise<void>
  ): Promise<void> {
    const ch = await this.ensureChannel();
    await ch.prefetch(1);

    await ch.consume(
      queueName,
      async (msg: ConsumeMessage | null) => {
        if (!msg) return;
        await this.handleIncomingMessage(queueName, msg, handler);
      },
      { noAck: false }
    );
  }

  /**
   * Permite drenar hasta `batchSize` mensajes de `q.embed` para enviarlos juntos a `/api/embed`.
   * Todos los mensajes del lote se confirman (`ack`) o reintentan individualmente.
   */
  async getBatch<T>(
    queueName: QueueName,
    batchSize: number
  ): Promise<Array<{ payload: T; msg: GetMessage }>> {
    const ch = await this.ensureChannel();
    const items: Array<{ payload: T; msg: GetMessage }> = [];

    for (let i = 0; i < batchSize; i += 1) {
      const msg = await ch.get(queueName, { noAck: false });
      if (!msg) break;
      try {
        const payload = JSON.parse(msg.content.toString('utf-8')) as T;
        items.push({ payload, msg });
      } catch (err) {
        await this.routeFailure(queueName, msg, err);
      }
    }

    return items;
  }

  ackMessage(msg: Message): void {
    this.requireChannel().ack(msg);
  }

  async getQueueStats(
    queueName: QueueName
  ): Promise<{ messageCount: number; consumerCount: number }> {
    const ch = await this.ensureChannel();
    const ok = await ch.checkQueue(queueName);
    return {
      messageCount: ok.messageCount,
      consumerCount: ok.consumerCount,
    };
  }

  /**
   * Purga las 7 colas RabbitMQ de v2 (invocado solo con `--reset` en `npm run auto`).
   */
  async purgeAllV2Queues(): Promise<Record<QueueName, number>> {
    const ch = await this.ensureChannel();
    const purged = {} as Record<QueueName, number>;
    for (const q of Object.values(RABBITMQ_TOPOLOGY.queues)) {
      const ok = await ch.purgeQueue(q.name);
      purged[q.name] = ok.messageCount;
    }
    return purged;
  }

  async failMessage(queueName: QueueName, msg: Message, err: unknown): Promise<void> {
    await this.routeFailure(queueName, msg, err);
  }

  private async handleIncomingMessage<T>(
    queueName: QueueName,
    msg: ConsumeMessage,
    handler: (payload: T, msg: ConsumeMessage) => Promise<void>
  ): Promise<void> {
    try {
      const payload = JSON.parse(msg.content.toString('utf-8')) as T;
      await handler(payload, msg);
      this.requireChannel().ack(msg);
    } catch (err) {
      await this.routeFailure(queueName, msg, err);
    }
  }

  private async routeFailure(
    queueName: QueueName,
    msg: Message,
    err: unknown
  ): Promise<void> {
    const ch = this.requireChannel();
    const headers = (msg.properties.headers ?? {}) as Record<string, unknown>;
    const retryCount = readRetryCount(headers);
    const errorReason = err instanceof Error ? err.message : String(err);
    const routingKey = ROUTING_KEY_BY_QUEUE[queueName] ?? RABBITMQ_TOPOLOGY.queues.dlq.routingKey;

    let decodedPayload: unknown = null;
    try {
      decodedPayload = JSON.parse(msg.content.toString('utf-8'));
    } catch {
      decodedPayload = msg.content.toString('utf-8');
    }

    if (retryCount < this.maxRetries) {
      const nextAttempt = retryCount + 1;
      console.warn(
        `[RabbitMQ] Reintento ${nextAttempt}/${this.maxRetries} para ${queueName}: ${errorReason}`
      );
      ch.publish(RABBITMQ_TOPOLOGY.exchange, routingKey, msg.content, {
        persistent: true,
        contentType: msg.properties.contentType || 'application/json',
        headers: {
          ...headers,
          'x-retry-count': nextAttempt,
          'x-last-error': errorReason.slice(0, 500),
        },
      });
      ch.ack(msg);
      return;
    }

    console.error(
      `[RabbitMQ] Enviando a ${RABBITMQ_TOPOLOGY.queues.dlq.name} tras ${retryCount} reintentos (${queueName}): ${errorReason}`
    );
    await this.publishToDlq({
      originalQueue: queueName,
      originalRoutingKey: routingKey,
      errorReason,
      retryCount,
      failedAt: new Date().toISOString(),
      payload: decodedPayload,
    });
    ch.ack(msg);
  }

  private async ensureChannel(): Promise<Channel> {
    if (!this.channel) {
      await this.connect();
    }
    return this.requireChannel();
  }

  private requireChannel(): Channel {
    if (!this.channel) {
      throw new Error('RabbitMQTopology no esta conectado.');
    }
    return this.channel;
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
    this.channel = null;
    this.connection = null;
  }
}
