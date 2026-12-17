// src/infrastructure/queue/RabbitMQAdapter.ts
import amqp from 'amqplib';
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
export interface ReconstructJobPayload {
  moduleId: string;
}

export class RabbitMQAdapter {
  private connection: ChannelModel | null = null;
  private channel: Channel | null = null;
  private readonly url: string;
  private readonly queueName: string;

  constructor() {
    this.url = process.env.RABBITMQ_URL || 'amqp://guest:guest@127.0.0.1:5672';
    this.queueName = process.env.QUEUE_RECONSTRUCT || 'code_reconstruction_queue';
  }

  async connect(): Promise<void> {
    if (this.channel) return;

    // Heartbeat de 60s para mantener viva la conexión durante inferencias largas de qwen2:7b
    this.connection = await amqp.connect(`${this.url}?heartbeat=60`);
    this.channel = await this.connection.createChannel();

    await this.channel.assertQueue(this.queueName, {
      durable: true, // Persiste los mensajes en disco si el servidor se reinicia
    });
  }

  async publishJob(payload: ReconstructJobPayload): Promise<void> {
    if (!this.channel) await this.connect();

    const buffer = Buffer.from(JSON.stringify(payload));
    this.channel!.sendToQueue(this.queueName, buffer, {
      persistent: true,
    });
  }

  /**
   * Consume exactamente 1 tarea a la vez (prefetch: 1).
   * No entrega el siguiente mensaje hasta que se ejecuta ack() o nack().
   */
  async consumeSequential(handler: (payload: ReconstructJobPayload) => Promise<void>): Promise<void> {
    if (!this.channel) await this.connect();

    await this.channel!.prefetch(1);
    console.log(`[RabbitMQ] Worker escuchando en '${this.queueName}' (Modo Serie: prefetch=1)...`);

    this.channel!.consume(
      this.queueName,
      async (msg: ConsumeMessage | null) => {
        if (!msg) return;

        try {
          const payload = JSON.parse(msg.content.toString()) as ReconstructJobPayload;
          await handler(payload);
          this.channel!.ack(msg);
        } catch (error) {
          console.error('[RabbitMQ] Error procesando mensaje, descartando sin reencolar en bucle:', error);
          // requeue: false evita bucles infinitos si un chunk corrupto hace fallar el parser
          this.channel!.nack(msg, false, false);
        }
      },
      { noAck: false }
    );
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
  }
}
