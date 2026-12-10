import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { context } from '@opentelemetry/api';
import { PrismaService } from '../prisma/prisma.service';
import { TaskQueueService } from '../queue/task-queue.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import { backoffDelayMs, loadOutboxConfig, transactionTimeoutMs } from './outbox-config';
import { TraceCarrier, contextFromCarrier } from '../queue/trace-context';

export interface OutboxRow {
  id: string;
  channel: 'KAFKA' | 'BULLMQ';
  eventType: string;
  aggregateId: string;
  payload: Record<string, string | boolean>;
  attempts: number;
  /** Per-task publish order (BIGSERIAL). Sent to consumers as a number. */
  seq?: bigint | number | null;
  /** Trace captured when the row was written (null for older rows). */
  traceContext?: TraceCarrier | null;
}

/**
 * userId, taskId and title of a BullMQ row. A missing or non-string field
 * fails the row, so the relay records the error and retries or dead-letters
 * it, instead of queueing a job that carries no valid user.
 */
function jobFields(row: OutboxRow): [string, string, string] {
  const read = (key: string): string => {
    const value = row.payload[key];
    if (typeof value !== 'string') {
      throw new Error(`Outbox row ${row.id} (${row.eventType}) has no string ${key} in its payload`);
    }
    return value;
  };
  return [read('userId'), read('taskId'), read('title')];
}

/**
 * JSON cannot carry a bigint, so seq goes out as a number. That is exact up to
 * 2^53 - 1 (about 9e15 rows); beyond that the publish fails loudly rather than
 * sending a rounded version that would order events wrongly.
 */
export function seqToNumber(seq: bigint | number, rowId: string): number {
  if (typeof seq === 'number' && !Number.isInteger(seq)) {
    throw new Error(`Outbox row ${rowId} seq ${String(seq)} is not an integer`);
  }
  // A bigint whose Number() is a safe integer converts exactly, so this one
  // check also catches a bigint that would be rounded.
  const value = Number(seq);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Outbox row ${rowId} seq ${String(seq)} is outside the safe integer range`);
  }
  return value;
}

type Outcome = 'none' | 'sent' | 'failed' | 'dead';

const PURGE_INTERVAL_MS = 60 * 60 * 1000;
const PURGE_BATCH_SIZE = 1000;
/** Upper bound on batches per purge run, so one run cannot monopolise the database. */
const MAX_PURGE_BATCHES = 100;

/**
 * Publishes committed outbox rows and marks them sent.
 *
 * Delivery is at-least-once: if the process dies after a publish but before
 * the row is marked sent, the row is published again. Every event carries the
 * event id (the outbox row id) so consumers can drop redeliveries:
 * notification-service does; search-service rejects stale or repeated writes
 * by the event seq (see dispatchWithTimeout).
 *
 * Each row is handled in its own short transaction: claim one row with
 * `FOR UPDATE SKIP LOCKED`, publish it with a timeout, mark it sent or failed,
 * commit. Several relays (one per replica) can run at once; a row is held by
 * one relay at a time and the others skip over it instead of waiting. Because
 * transactions are per row, a slow broker costs one row's timeout, not the
 * `sentAt` marks of a whole batch.
 */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastPurgeAt = 0;

  // Retry schedule and dead-letter limit: see outbox-config.ts. A row that has
  // failed `maxAttempts` times is marked failed and is no longer retried; it
  // stays in the table for inspection and for `outbox-replay` (see README).
  readonly config = loadOutboxConfig();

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
    this.timer = setInterval(() => void this.tick(), this.config.intervalMs);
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
      } while (processed === this.config.batchSize);
    } catch (err) {
      this.logger.error(`Outbox poll failed: ${(err as Error).message}`);
    }

    try {
      await this.purgeIfDue();
    } catch (err) {
      this.logger.error(`Outbox purge failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Deletes sent rows older than `retentionHours`, at most once an hour, in
   * batches of 1000 so no single statement holds locks for long. Rows that were
   * dead-lettered are never deleted: they wait for `outbox-replay` (see README).
   * Returns how many rows were deleted.
   */
  async purgeIfDue(now: number = Date.now()): Promise<number> {
    if (now - this.lastPurgeAt < PURGE_INTERVAL_MS) return 0;
    this.lastPurgeAt = now;

    const cutoff = new Date(now - this.config.retentionHours * 60 * 60 * 1000);
    // Prisma stores DateTime in "timestamp" columns (no time zone) as UTC. A
    // bare comparison with a timestamptz value reads the column in the session
    // TimeZone, which is wrong on a server not set to UTC, so both sides are
    // compared as UTC timestamps. The cutoff is sent as an ISO string with a Z
    // offset so its meaning does not depend on how the driver types a Date.
    let total = 0;
    for (let i = 0; i < MAX_PURGE_BATCHES; i++) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "outbox_events"
        WHERE "id" IN (
          SELECT "id" FROM "outbox_events"
          WHERE "sentAt" IS NOT NULL AND "failedAt" IS NULL
            AND "sentAt" < (${cutoff.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          LIMIT ${PURGE_BATCH_SIZE})`;
      total += deleted;
      if (deleted < PURGE_BATCH_SIZE) break;
    }
    if (total > 0) this.logger.log(`Purged ${total} sent outbox row(s) older than ${this.config.retentionHours} h`);
    return total;
  }

  /**
   * Handles up to `batchSize` pending rows, one transaction each, and returns
   * how many rows were handled (sent, failed or dead-lettered).
   *
   * A failed publish is recorded on the row (with its next attempt time) and
   * the batch carries on: the claim query keeps later events of the same task
   * behind it. A row that has used up its attempts is dead-lettered
   * (`failedAt` set).
   */
  async processBatch(): Promise<number> {
    let handled = 0;
    for (let i = 0; i < this.config.batchSize; i++) {
      const outcome = await this.processOne();
      if (outcome === 'none') break;
      handled++;
    }
    return handled;
  }

  /** Claims, publishes and marks one row in a single short transaction. */
  private async processOne(): Promise<Outcome> {
    return this.prisma.$transaction(
      async (tx): Promise<Outcome> => {
        // Per-task ordering. The NOT EXISTS guard skips a row while an earlier
        // row of the same task and channel is still pending, whether it is
        // locked by another relay, backing off after a failure, or simply not
        // published yet. A dead-lettered row (failedAt set) no longer blocks.
        // So a failure does not need to stop the batch: later rows of other
        // tasks may go ahead, later rows of the same task wait their turn.
        //
        // Order is by "seq", a sequence value taken when the row is inserted.
        // The writer has already locked the task row by then, so writers of the
        // same task are serialised and their seq values follow commit order,
        // and the rows of one multi-row insert get ascending values. "createdAt"
        // would not do: its default is the transaction start time, so a writer
        // that started first but waited on the task row lock would sort before
        // the writer that committed first. A sequence can leave gaps after a
        // rollback, which is harmless because only the order is used. Not
        // verified against a live database.
        // "nextAttemptAt" is a UTC "timestamp" with no time zone (Prisma's
        // DateTime), so it is compared with now() in UTC; a bare now() would
        // read the column in the session TimeZone and break the backoff on a
        // server not set to UTC.
        const [row] = await tx.$queryRaw<OutboxRow[]>`
          SELECT o."id", o."channel", o."eventType", o."aggregateId", o."payload", o."attempts", o."seq", o."traceContext"
          FROM "outbox_events" o
          WHERE o."sentAt" IS NULL AND o."failedAt" IS NULL
            AND (o."nextAttemptAt" IS NULL OR o."nextAttemptAt" <= (now() AT TIME ZONE 'UTC'))
            AND NOT EXISTS (
              SELECT 1 FROM "outbox_events" o2
              WHERE o2."aggregateId" = o."aggregateId"
                AND o2."channel" = o."channel"
                AND o2."sentAt" IS NULL
                AND o2."failedAt" IS NULL
                AND o2."seq" < o."seq"
            )
          ORDER BY o."seq"
          LIMIT 1
          FOR UPDATE OF o SKIP LOCKED`;
        if (!row) return 'none';

        try {
          await this.dispatchWithTimeout(row);
        } catch (err) {
          const message = (err as Error).message ?? String(err);
          this.logger.warn(
            `Outbox publish failed for ${row.eventType} ${row.id} (attempt ${row.attempts + 1}): ${message}`,
          );
          const deadLetter = row.attempts + 1 >= this.config.maxAttempts;
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: {
              attempts: { increment: 1 },
              lastError: message.slice(0, 500),
              ...(deadLetter
                ? { failedAt: new Date() }
                : {
                    nextAttemptAt: new Date(
                      Date.now() +
                        backoffDelayMs(
                          row.attempts,
                          this.config.backoffBaseMs,
                          this.config.backoffCapMs,
                        ),
                    ),
                  }),
            },
          });
          if (deadLetter) {
            this.logger.error(
              `Outbox row ${row.id} (${row.eventType}) dead-lettered after ${row.attempts + 1} attempts: ${message}`,
            );
            return 'dead';
          }
          return 'failed';
        }

        await tx.outboxEvent.update({
          where: { id: row.id },
          data: { sentAt: new Date(), attempts: { increment: 1 }, lastError: null },
        });
        return 'sent';
      },
      // The row lock is held while publishing, so the transaction must outlast
      // the publish timeout (and then some).
      { maxWait: 5000, timeout: transactionTimeoutMs(this.config) },
    );
  }

  /**
   * Runs the dispatch under the trace stored on the row and gives up after
   * `publishTimeoutMs`. Giving up does not cancel the send: kafkajs keeps it,
   * and its own retries, running, so an abandoned publish may still reach the
   * broker later.
   *
   * What limits the damage: the row is retried after a backoff with the same
   * event id, and later rows of the same task wait behind it (see the claim
   * query) until it is acknowledged. The producer is idempotent with one
   * request in flight (see KAFKA_PRODUCER_CONFIG), which orders sends that are
   * in flight or queued on the same producer: kafkajs takes a per-broker lock,
   * so a send the relay timed out on, and is still waiting on the broker, is
   * written before anything sent after it. A second copy of an event is dropped
   * by notification-service (unique sourceEventId) and, for BullMQ, by the
   * jobId.
   *
   * What the producer does not cover. Idempotence dedupes a retry of the SAME
   * batch (same sequence number). When an attempt fails, kafkajs rolls the
   * sequence back and the retry takes whatever sequence is next. So if the
   * abandoned send is waiting out a retry backoff while the relay's own retry
   * and the next event of the task go through, the abandoned send wakes up,
   * takes a later sequence and is written as a new batch, after those events.
   * The window is the producer's 5 retries (roughly ten seconds). A different
   * replica's producer has its own producer id and is not ordered against this
   * one at all. In those cases a late copy of an event can land after a later
   * event of the same task.
   *
   * Closed on the consumer side. Every event carries the outbox row seq (see
   * dispatch), which grows per task in publish order. search-service writes
   * with Elasticsearch external versioning, version = seq, so a late copy with
   * a lower seq is rejected with a 409 that the consumer treats as success. A
   * delete leaves a tombstone for index.gc_deletes (60 s default, unchanged),
   * which covers the retry window, so a late task.created cannot resurrect a
   * deleted task. notification-service drops repeats by event id.
   *
   * Residuals. A late copy that arrives more than 60 s after a delete is not
   * caught (tombstone gone). Events without a seq (published before this
   * change) are written unversioned. A seq beyond 2^53-1 fails the publish
   * instead of being rounded. The delete tombstone and 409 behaviour are as
   * documented by Elasticsearch but were not run against a live cluster.
   */
  private async dispatchWithTimeout(row: OutboxRow): Promise<void> {
    // The relay runs from a timer with no active span, so restore the trace
    // stored on the row: the Kafka publish and the BullMQ inject both read the
    // active context.
    const work = context.with(contextFromCarrier(row.traceContext), () =>
      this.dispatch(row),
    );
    // If the timeout wins, a later failure of `work` must not go unhandled.
    work.catch(() => undefined);

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`publish timed out after ${this.config.publishTimeoutMs} ms`)),
        this.config.publishTimeoutMs,
      );
    });
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async dispatch(row: OutboxRow): Promise<void> {
    if (row.channel === 'KAFKA') {
      // seq lets consumers version their writes, so a late copy of an older
      // event cannot overwrite a newer one (search-service uses it as the
      // Elasticsearch external version).
      const payload =
        row.seq === undefined || row.seq === null
          ? row.payload
          : { ...row.payload, seq: seqToNumber(row.seq, row.id) };
      await this.kafkaProducer.publish(row.eventType, row.aggregateId, payload, row.id);
      return;
    }

    // BullMQ dedupes on jobId, so a replayed row does not enqueue a second job.
    switch (row.eventType) {
      case 'task.created':
        await this.taskQueue.publishTaskCreated(...jobFields(row), row.id);
        return;
      case 'task.completed':
        await this.taskQueue.publishTaskCompleted(...jobFields(row), row.id);
        return;
      default:
        throw new Error(`Unknown BullMQ event type: ${row.eventType}`);
    }
  }
}
