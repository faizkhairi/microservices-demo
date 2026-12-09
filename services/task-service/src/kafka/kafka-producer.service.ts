import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ClientKafka } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';

/**
 * kafkajs producer settings that keep one task's events in order.
 *
 * - idempotent: the broker drops a re-sent batch it already wrote (same
 *   producer id and sequence number), so a retry after a lost response neither
 *   duplicates nor reorders. kafkajs 2.2.4 refuses any acks other than -1 (all
 *   in-sync replicas) for an idempotent producer, so acks=all is forced, and it
 *   serialises produce requests per broker with a lock.
 * - maxInFlightRequests 1: one unacknowledged request per connection.
 * - retry.retries 5: bounded on purpose. kafkajs logs "Limiting retries for the
 *   idempotent producer may invalidate EoS guarantees" at startup; that is
 *   accepted, because the relay re-sends a failed row anyway and consumers
 *   drop repeats. Unbounded retries would be worse here: every send the relay
 *   gives up on would keep retrying in the background for as long as the
 *   broker is down, and all of them would land when it came back.
 *
 * What this does not do is in OutboxRelayService.dispatchWithTimeout.
 */
export const KAFKA_PRODUCER_CONFIG = {
  allowAutoTopicCreation: true,
  idempotent: true,
  maxInFlightRequests: 1,
  retry: { retries: 5 },
};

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
      producer: KAFKA_PRODUCER_CONFIG,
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
