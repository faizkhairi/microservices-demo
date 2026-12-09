import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ClientKafka } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';

@Injectable()
export class KafkaProducerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaProducerService.name);
  private client: ClientKafka;

  async onModuleInit() {
    this.client = new ClientKafka({
      client: {
        clientId: 'task-service-producer',
        brokers: [(process.env.KAFKA_BROKERS || 'localhost:9092')],
      },
      producer: {
        allowAutoTopicCreation: true,
      },
    });

    await this.client.connect();
    this.logger.log('Kafka producer connected');
  }

  async onModuleDestroy() {
    await this.client.close();
  }

  /**
   * Publishes one event and resolves only when the broker has acknowledged it,
   * so the outbox relay knows whether the row can be marked sent. Rejects when
   * the publish fails.
   *
   * The message key is the aggregate id, which keeps all events of one task on
   * the same partition and therefore in order. The outbox id travels in the
   * payload and in a header so consumers can drop redeliveries.
   */
  async publish(
    topic: string,
    key: string,
    payload: Record<string, unknown>,
    eventId: string,
  ): Promise<void> {
    this.logger.log(`Publishing ${topic} for ${key} (event ${eventId})`);
    await lastValueFrom(
      this.client.emit(topic, {
        key,
        value: { ...payload, eventId },
        headers: { 'event-id': eventId },
      }),
      { defaultValue: undefined },
    );
  }
}
