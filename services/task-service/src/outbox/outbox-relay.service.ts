import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { context } from '@opentelemetry/api';
import { PrismaService } from '../prisma/prisma.service';
import { TaskQueueService } from '../queue/task-queue.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import { TraceCarrier, contextFromCarrier } from '../queue/trace-context';

export interface OutboxRow {
  id: string;
  channel: 'KAFKA' | 'BULLMQ';
  eventType: string;
  aggregateId: string;
  payload: Record<string, string>;
  attempts: number;
  /** Trace captured when the row was written (null for older rows). */
  traceContext?: TraceCarrier | null;
}

/**
 * Publishes committed outbox rows and marks them sent.
 *
 * Delivery is at-least-once: if the process dies after a publish but before
 * the row is marked sent, the row is published again. Consumers therefore
 * dedupe on the event id (the outbox row id), which every event carries.
 *
 * Several relays (one per replica) can run at once. Each claims its batch with
 * `FOR UPDATE SKIP LOCKED`, so a row is held by one relay at a time and the
 * others skip over it instead of waiting.
 */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  private readonly batchSize = parseInt(process.env.OUTBOX_BATCH_SIZE || '50', 10);
  private readonly intervalMs = parseInt(process.env.OUTBOX_POLL_INTERVAL_MS || '1000', 10);
  // Dead letter: a row that has failed this many times is marked failed and is
  // no longer retried. It stays in the table for inspection and manual replay,
  // and the rows behind it are published instead of waiting on it forever.
  private readonly maxAttempts = parseInt(process.env.OUTBOX_MAX_ATTEMPTS || '10', 10);

  constructor(
    private readonly prisma: PrismaService,
    private readonly taskQueue: TaskQueueService,
    private readonly kafkaProducer: KafkaProducerService,
  ) {}

  onModuleInit() {
    if (process.env.OUTBOX_RELAY_ENABLED === 'false') {
      this.logger.log('Outbox relay disabled (OUTBOX_RELAY_ENABLED=false)');
      return;
    }
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One poll: keeps draining while full batches come back. Never overlaps itself. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let processed: number;
      do {
        processed = await this.processBatch();
      } while (processed === this.batchSize);
    } catch (err) {
      this.logger.error(`Outbox poll failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Claims up to `batchSize` pending rows and publishes them in order.
   * Returns how many were published. A failed publish is recorded on the row
   * and ends the batch, so later events are not sent ahead of it, until the
   * row has used up its attempts: then it is dead-lettered (`failedAt` set)
   * and the batch carries on with the rows behind it.
   */
  async processBatch(): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<OutboxRow[]>`
          SELECT "id", "channel", "eventType", "aggregateId", "payload", "attempts", "traceContext"
          FROM "outbox_events"
          WHERE "sentAt" IS NULL AND "failedAt" IS NULL
          ORDER BY "createdAt", "id"
          LIMIT ${this.batchSize}
          FOR UPDATE SKIP LOCKED`;

        let published = 0;
        for (const row of rows) {
          try {
            // The relay runs from a timer with no active span, so restore the
            // trace stored on the row: the Kafka publish and the BullMQ inject
            // both read the active context.
            await context.with(contextFromCarrier(row.traceContext), () =>
              this.dispatch(row),
            );
          } catch (err) {
            const message = (err as Error).message ?? String(err);
            this.logger.warn(
              `Outbox publish failed for ${row.eventType} ${row.id} (attempt ${row.attempts + 1}): ${message}`,
            );
            const deadLetter = row.attempts + 1 >= this.maxAttempts;
            await tx.outboxEvent.update({
              where: { id: row.id },
              data: {
                attempts: { increment: 1 },
                lastError: message.slice(0, 500),
                ...(deadLetter ? { failedAt: new Date() } : {}),
              },
            });
            if (deadLetter) {
              this.logger.error(
                `Outbox row ${row.id} (${row.eventType}) dead-lettered after ${row.attempts + 1} attempts: ${message}`,
              );
              continue;
            }
            break;
          }
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: { sentAt: new Date(), attempts: { increment: 1 }, lastError: null },
          });
          published++;
        }
        return published;
      },
      // Row locks are held while publishing, so give the transaction room.
      { maxWait: 5000, timeout: 30000 },
    );
  }

  private async dispatch(row: OutboxRow): Promise<void> {
    const { userId, taskId, title } = row.payload;

    if (row.channel === 'KAFKA') {
      await this.kafkaProducer.publish(row.eventType, row.aggregateId, row.payload, row.id);
      return;
    }

    // BullMQ dedupes on jobId, so a replayed row does not enqueue a second job.
    switch (row.eventType) {
      case 'task.created':
        await this.taskQueue.publishTaskCreated(userId, taskId, title, row.id);
        return;
      case 'task.completed':
        await this.taskQueue.publishTaskCompleted(userId, taskId, title, row.id);
        return;
      default:
        throw new Error(`Unknown BullMQ event type: ${row.eventType}`);
    }
  }
}
