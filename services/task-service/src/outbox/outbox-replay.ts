import { Prisma, PrismaClient } from '@prisma/client';
import { loadReplayConfig, replayTransactionTimeoutMs } from './outbox-config';

type ReplayDb = Pick<PrismaClient, 'outboxEvent' | '$transaction'>;

export const REPLAY_HELP = `Put dead-lettered outbox rows back in the queue.

Usage (inside the running container, or any shell with DATABASE_URL set):
  node dist/outbox/outbox-replay.js <row id> [--force]
  node dist/outbox/outbox-replay.js --all [--force]
  node dist/outbox/outbox-replay.js <row id> | --all --skip-retention
  node dist/outbox/outbox-replay.js --help

From a source checkout the same thing runs through ts-node:
  npm run outbox:replay:dev -- <row id> [--force]

A replayed row clears failedAt, attempts and nextAttemptAt, so the relay treats
it as new. lastError is kept for inspection. Only dead-lettered rows are
touched: a row that is pending or already sent is left alone.

Ordering. Later events of the same task are published once a row is
dead-lettered, so a replayed row would reach consumers after them, out of
order. Consumers are idempotent but not order-safe (the search index would
re-index a task that was already deleted). By default a KAFKA row is therefore
REFUSED when a later row for the same task and channel has already been sent,
and the reason is printed. The check runs in a transaction: it first locks the
later rows of the task, which waits for a relay that is publishing one of them
right now (in flight) to commit, and then re-queues the row only if no later
row was sent. A row that is not re-queued is reported as refused; it stays
dead-lettered unless someone else already changed it. Sent rows are purged
after OUTBOX_RETENTION_HOURS (168 by default), so a row
created before that window is refused too, because its later events
may be gone and the check could not see them. --all replays the safe rows and
lists the refused ones. Pass --force to
replay a refused row anyway, when you have checked that its consumers can
take it out of order. BULLMQ rows skip the check: notification jobs are
independent, so late delivery is harmless. A replayed row whose job was
already enqueued is ignored by BullMQ through the job id, but only while
BullMQ still holds that job. No removeOnComplete or removeOnFail is set
today; setting one would let a replay enqueue a duplicate. Run the command with the same environment as the relay: the retention
window (OUTBOX_RETENTION_HOURS) and the transaction timeout (derived from
OUTBOX_PUBLISH_TIMEOUT_MS) are read from it, and a shell with other values
judges the rows against the wrong window. Only those two settings are read;
other bad OUTBOX_* variables do not stop the command. --skip-retention
turns off the retention refusal only, and keeps the ordering check: use it
when this shell cannot carry the relay's OUTBOX_RETENTION_HOURS and you know
the later events of the row were not purged. --force skips both checks and
reads neither OUTBOX_RETENTION_HOURS nor OUTBOX_PUBLISH_TIMEOUT_MS.

Replaying one row by id: if an earlier dead-lettered KAFKA row of the same
task is not part of the run, the row is REFUSED and the earlier row is named,
because sending this one first would put the earlier one out of order. Replay
the earlier row first, or use --all to include it, or --force to skip the
check.

A row that fails (a timeout, a lost connection) does not stop the run, and
the rows of other tasks are still replayed. A failed row may be unchanged (a
connection lost at commit leaves its state unknown): check it before
re-running. Later KAFKA rows of the same task are SKIPPED and listed after a
row that failed or was refused, because sending them first would put the
earlier row out of order; fix the cause or use --force, then re-run. BULLMQ
and --force rows are updated in one batch, and the update reports a count
only: when it changes fewer rows than it was given (a shortfall), a warning
lists the ids tried, the outcome per row is unknown, and a row that someone
else re-queued or deleted at the same time gives the same warning.

A row refused because it is no longer dead-lettered (someone re-queued,
sent or deleted it meanwhile) does not hold back later rows of its task: it
is already out of the dead-letter set. A row that is still dead-lettered and
its blocker cannot be found (purged or deleted meanwhile) does hold back
later rows of its task: check it, then re-run or use --force.

--all replays the rows that were dead-lettered when it read them. A row
dead-lettered while the run is going is left for the next run.

The exit code is 1 when any row was refused or failed, when a shortfall was
reported, or when the arguments are wrong.
`;

export type ReplayTarget = { id: string } | { all: true };
export type ReplayArgs = ReplayTarget & { force: boolean; skipRetention: boolean };

export interface ReplayOptions {
  force: boolean;
  /**
   * Sent rows are purged after this many hours (OUTBOX_RETENTION_HOURS). A
   * guarded row created before the window is refused without --force: its later
   * siblings may have been purged, and the ordering check could not see them.
   * Required, so a caller that forgets it fails to compile instead of silently
   * skipping the check; null skips the check on purpose.
   */
  retentionHours: number | null;
  /**
   * OUTBOX_PUBLISH_TIMEOUT_MS of the relay. The replay transaction waits for a
   * relay that is publishing, so its timeout is derived from this
   * (replayTransactionTimeoutMs), not fixed.
   */
  publishTimeoutMs: number;
  /** The clock, for tests. */
  now?: Date;
}

export interface RefusedRow {
  id: string;
  aggregateId: string;
  channel: string;
  reason: string;
}

export interface FailedRow {
  id: string;
  aggregateId: string;
  channel: string;
  error: string;
}

export interface ReplayResult {
  replayed: number;
  /** Rows confirmed re-queued, in the order they were handled. */
  replayedIds: string[];
  refused: RefusedRow[];
  /** Rows whose re-queue threw (a timeout, a lost connection). They stay dead-lettered. */
  failed: FailedRow[];
  /**
   * Rows not tried because an earlier KAFKA row of the same task failed or
   * was refused in this run: replaying them first would send them ahead of it. They stay
   * dead-lettered.
   */
  skipped: SkippedRow[];
  /**
   * Set when the BULLMQ and --force update changed fewer rows than it was
   * given. updateMany returns a count, not ids, so the ids tried are listed.
   */
  batchShortfall?: { attempted: string[]; requeued: number };
}

export interface SkippedRow {
  id: string;
  aggregateId: string;
  channel: string;
  reason: string;
}

export function parseReplayArgs(argv: string[]): ReplayArgs {
  const flags = argv.filter((arg) => arg.startsWith('--'));
  const unknown = flags.filter((flag) => flag !== '--all' && flag !== '--force' && flag !== '--skip-retention');
  if (unknown.length > 0) {
    throw new Error(`Unknown option ${unknown.join(', ')}. Use --help for usage.`);
  }

  const all = flags.includes('--all');
  const force = flags.includes('--force');
  const skipRetention = flags.includes('--skip-retention');
  const ids = argv.filter((arg) => !arg.startsWith('--'));

  if (all && ids.length > 0) {
    throw new Error('Pass either a row id or --all, not both');
  }
  if (all) return { all: true, force, skipRetention };
  if (ids.length === 1) return { id: ids[0], force, skipRetention };
  throw new Error('Usage: outbox-replay <row id> | --all [--force] [--skip-retention]. Use --help for details.');
}

/**
 * Re-queues one dead-lettered row, unless a later row of the same task and
 * channel has been sent.
 *
 * Why two statements in one transaction. The relay holds a row lock while it
 * publishes and sets sentAt only when its transaction commits. A plain
 * NOT EXISTS (sentAt IS NOT NULL) therefore cannot see a later row that is
 * being published right now, and the dead row would be re-queued and delivered
 * after it. So the transaction first reads the task's later rows FOR UPDATE
 * (without SKIP LOCKED): that waits for an in-flight relay to commit or roll
 * back. The conditional UPDATE then runs as a new statement under READ
 * COMMITTED, with a fresh snapshot that sees what the relay committed. Under
 * REPEATABLE READ the snapshot would be taken before the wait, so the
 * isolation level is set explicitly.
 *
 * The lock read takes only rows with sentAt NULL. A row that is already sent
 * needs no lock: the UPDATE sees it through its own snapshot. A row that is in
 * flight shows NULL in the lock read's snapshot (the relay has not committed),
 * so it still matches and the read waits for it. When the relay commits during
 * the wait, Postgres re-checks the row, finds sentAt set and drops it from the
 * locked set; the UPDATE that follows then sees sentAt and refuses the row.
 * Without the condition the read would lock every later sent row of the task
 * (up to the retention window) and block the purge of those rows meanwhile.
 *
 * The lock read also queues the relays for these rows (they skip locked rows),
 * which is harmless: the transaction is short. Not run against a live
 * database here.
 *
 * Residual race. A later row inserted after the lock read, and claimed and
 * locked by the relay before the UPDATE runs, is invisible to both: it was
 * not in the lock read's result, and its sentAt is still NULL when the UPDATE
 * looks. The dead row is then re-queued and can be delivered after that later
 * row. The window is the gap between two statements of one short transaction.
 * Closing it needs a lock that blocks inserts for the task (an advisory lock
 * the relay also takes, or SERIALIZABLE), which is more than this CLI is worth.
 *
 * The transaction timeout comes from the relay's publish timeout: the lock
 * read can wait as long as the relay holds its lock.
 *
 * Returns the number of rows changed. 0 means the row was not re-queued: at
 * the time of the UPDATE a later row was sent (including one that committed
 * during the wait), or the row was no longer dead-lettered. The follow-up
 * reads in explainRefusal run after the UPDATE, so they can find the row still
 * dead-lettered with no later sent row: the later row was purged or deleted in
 * between, or someone else re-queued the row and it was dead-lettered again
 * before the read. Both block the task's later rows.
 *
 * It resets the same columns as the unconditional path: failedAt, attempts and
 * nextAttemptAt (null means due now).
 */
async function requeueUnlessLaterSent(
  prisma: ReplayDb,
  row: { id: string; aggregateId: string; channel: string; seq: bigint },
  timeoutMs: number,
): Promise<number> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT 1 FROM "outbox_events"
        WHERE "aggregateId" = ${row.aggregateId}
          AND "channel" = ${row.channel}::"OutboxChannel"
          AND "seq" > ${row.seq}
          AND "sentAt" IS NULL
        FOR UPDATE`;
      return tx.$executeRaw`
        UPDATE "outbox_events" AS o
        SET "failedAt" = NULL, "attempts" = 0, "nextAttemptAt" = NULL
        WHERE o."id" = ${row.id}
          AND o."failedAt" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM "outbox_events" l
            WHERE l."aggregateId" = o."aggregateId"
              AND l."channel" = o."channel"
              AND l."seq" > o."seq"
              AND l."sentAt" IS NOT NULL
          )`;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5000,
      timeout: timeoutMs,
    },
  );
}

async function explainRefusal(
  prisma: ReplayDb,
  row: { id: string; aggregateId: string; channel: string; seq: bigint },
): Promise<{ refused: RefusedRow; blocksLater: boolean }> {
  // Re-read the row first. A row that is no longer dead-lettered (someone else
  // re-queued, sent or deleted it) is not an ordering problem, whatever has
  // been sent after it: nothing is replayed, so no later row waits on it. Only
  // a row that is still dead-lettered can be "out of order" or hold later rows.
  const stillDead = await prisma.outboxEvent.findFirst({
    where: { id: row.id, failedAt: { not: null } },
    select: { id: true },
  });
  if (!stillDead) {
    return {
      refused: {
        id: row.id,
        aggregateId: row.aggregateId,
        channel: row.channel,
        reason:
          'it was not re-queued: it is no longer dead-lettered (already re-queued, sent or deleted by someone ' +
          'else). Nothing was changed; check the row and re-run if it is still needed.',
      },
      blocksLater: false,
    };
  }
  const later = await prisma.outboxEvent.findFirst({
    where: {
      aggregateId: row.aggregateId,
      channel: row.channel as 'KAFKA' | 'BULLMQ',
      seq: { gt: row.seq },
      sentAt: { not: null },
    },
    select: { id: true },
    orderBy: { seq: 'asc' },
  });
  if (later) {
    return {
      refused: {
        id: row.id,
        aggregateId: row.aggregateId,
        channel: row.channel,
        reason:
          `a later ${row.channel} event of task ${row.aggregateId} (row ${later.id}) was already sent, ` +
          'so replaying this one would deliver it out of order. Re-run with --force to replay it anyway.',
      },
      blocksLater: true,
    };
  }
  // Still dead-lettered, yet no later sent row is visible although the UPDATE
  // changed nothing: the later row that blocked it was purged or deleted
  // between the UPDATE and this read. It is still an ordering problem for the
  // task's later rows, so they are held back.
  return {
    refused: {
      id: row.id,
      aggregateId: row.aggregateId,
      channel: row.channel,
      reason:
        'it was not re-queued and is still dead-lettered, but the later event that blocked it can no longer ' +
        'be found (purged or deleted meanwhile). Check the row and the consumers of the task, then re-run, or ' +
        're-run with --force to replay it anyway. Later rows of the task are held back until then.',
    },
    blocksLater: true,
  };
}

export async function replayDeadLettered(
  prisma: ReplayDb,
  target: ReplayTarget,
  options: ReplayOptions,
): Promise<ReplayResult> {
  const dead = await prisma.outboxEvent.findMany({
    where: {
      failedAt: { not: null },
      ...('id' in target ? { id: target.id } : {}),
    },
    select: { id: true, aggregateId: true, channel: true, seq: true, createdAt: true },
    orderBy: { seq: 'asc' },
  });
  const cutoff =
    options.retentionHours === null
      ? undefined
      : new Date((options.now ?? new Date()).getTime() - options.retentionHours * 3_600_000);

  const timeoutMs = replayTransactionTimeoutMs(options);
  const refused: RefusedRow[] = [];
  const failed: FailedRow[] = [];
  const skipped: SkippedRow[] = [];
  // Tasks that have a failed or refused row: later KAFKA rows of the task wait.
  const blocked = new Map<string, { id: string; cause: 'failed' | 'refused' }>();
  const replayedIds: string[] = [];
  const unconditional: typeof dead = [];
  const fail = (row: { id: string; aggregateId: string; channel: string }, err: unknown) =>
    failed.push({
      id: row.id,
      aggregateId: row.aggregateId,
      channel: row.channel,
      error: err instanceof Error ? err.message : String(err),
    });

  for (const row of dead) {
    // --force replays regardless. The guard does not apply to BULLMQ rows:
    // notification jobs are independent, so late delivery is harmless.
    if (options.force || row.channel === 'BULLMQ') {
      unconditional.push(row);
      continue;
    }
    // A row that failed (a transaction timeout, a lost connection) or was
    // refused must not end the run: the rest are still replayed and the outcome
    // is reported. But a later row of the same task is not replayed after it:
    // it would be sent first, and the earlier row could then only be replayed
    // out of order (it would be refused again, or need --force). Only KAFKA
    // rows reach this point (BULLMQ rows and --force rows go to the
    // unconditional batch above, which has no ordering), so the task id alone
    // is the key.
    const key = row.aggregateId;
    const blockedBy = blocked.get(key);
    if (blockedBy !== undefined) {
      skipped.push({
        id: row.id,
        aggregateId: row.aggregateId,
        channel: row.channel,
        reason:
          `an earlier ${row.channel} event of task ${row.aggregateId} (row ${blockedBy.id}) ` +
          `${blockedBy.cause === 'failed' ? 'failed' : 'was refused'} in this run, so replaying this one first ` +
          `would deliver it out of order. ${
            blockedBy.cause === 'failed'
              ? 'Fix the cause and re-run.'
              : 'Re-run with --force once you have checked that its consumers can take them out of order.'
          }`,
      });
      continue;
    }
    if (cutoff !== undefined && row.createdAt < cutoff) {
      refused.push({
        id: row.id,
        aggregateId: row.aggregateId,
        channel: row.channel,
        reason:
          `it was created more than ${options.retentionHours} h ago, which is older than the retention window of ` +
          `${options.retentionHours} h: sent later events of task ${row.aggregateId} may already have been purged, so ` +
          'the ordering check cannot be trusted. Re-run with --force once you have checked that its consumers can ' +
          'take it out of order.',
      });
      blocked.set(key, { id: row.id, cause: 'refused' });
      continue;
    }
    try {
      // A single-id run holds only this row, so any earlier dead-lettered KAFKA
      // row of the same task is outside it and would be left behind: this row
      // would be sent, and the earlier one could then only be replayed out of
      // order. The row itself needs no exclusion: seq < its own seq never
      // matches it. With --all the run holds every row that was dead-lettered
      // when the snapshot was read, so there is nothing to look up for those. A
      // row dead-lettered after the snapshot, while the run is going, is not in
      // the run: it is left for the next run. It is not re-checked per row,
      // because that would cost a query per Kafka row and still leave a window
      // between the check and the update.
      if ('id' in target) {
        const earlier = await prisma.outboxEvent.findFirst({
          where: {
            aggregateId: row.aggregateId,
            channel: 'KAFKA',
            failedAt: { not: null },
            seq: { lt: row.seq },
          },
          select: { id: true },
          orderBy: { seq: 'asc' },
        });
        if (earlier) {
          refused.push({
            id: row.id,
            aggregateId: row.aggregateId,
            channel: row.channel,
            reason:
              `an earlier dead-lettered ${row.channel} event of task ${row.aggregateId} (row ${earlier.id}) is not part ` +
              `of this run, so replaying this one first would deliver it out of order. Replay ${earlier.id} first, ` +
              'or run with --all to include it, or re-run with --force once you have checked that its consumers can ' +
              'take it out of order.',
          });
          blocked.set(key, { id: row.id, cause: 'refused' });
          continue;
        }
      }
      const changed = await requeueUnlessLaterSent(prisma, row, timeoutMs);
      if (changed > 0) {
        replayedIds.push(row.id);
      } else {
        const explained = await explainRefusal(prisma, row);
        refused.push(explained.refused);
        if (explained.blocksLater) {
          blocked.set(key, { id: row.id, cause: 'refused' });
        }
      }
    } catch (err) {
      fail(row, err);
      blocked.set(key, { id: row.id, cause: 'failed' });
    }
  }

  let replayed = replayedIds.length;
  let batchShortfall: ReplayResult['batchShortfall'];
  if (unconditional.length > 0) {
    try {
      const result = await prisma.outboxEvent.updateMany({
        where: { id: { in: unconditional.map((row) => row.id) }, failedAt: { not: null } },
        data: { failedAt: null, attempts: 0, nextAttemptAt: null },
      });
      replayed += result.count;
      // updateMany returns a count, not ids: list them only when all matched.
      if (result.count === unconditional.length) {
        replayedIds.push(...unconditional.map((row) => row.id));
      } else {
        batchShortfall = { attempted: unconditional.map((row) => row.id), requeued: result.count };
      }
    } catch (err) {
      for (const row of unconditional) fail(row, err);
    }
  }
  return { replayed, replayedIds, refused, failed, skipped, ...(batchShortfall ? { batchShortfall } : {}) };
}

/** Runs a replay, prints the outcome, and returns the process exit code. */
export async function runReplay(
  prisma: ReplayDb,
  args: ReplayTarget & { force: boolean },
  out: Pick<Console, 'log' | 'error'> = console,
  settings: { retentionHours: number | null; publishTimeoutMs: number; now?: Date },
): Promise<number> {
  const { replayed, replayedIds, refused, failed, skipped, batchShortfall } = await replayDeadLettered(prisma, args, {
    force: args.force,
    ...settings,
  });
  out.log(`Re-queued ${replayed} dead-lettered outbox row(s)${replayedIds.length > 0 ? `: ${replayedIds.join(', ')}` : ''}`);
  for (const row of refused) {
    out.error(`Refused ${row.id}: ${row.reason}`);
  }
  for (const row of failed) {
    out.error(`Failed ${row.id}: ${row.error}. The row may be unchanged; check its state before re-running.`);
  }
  for (const row of skipped) {
    out.error(`Skipped ${row.id}: ${row.reason}`);
  }
  if (batchShortfall) {
    out.error(
      `Warning: ${batchShortfall.requeued} of ${batchShortfall.attempted.length} row(s) in the BULLMQ and --force ` +
        'batch were re-queued. The update reports a count only, so the ids below are the rows tried and the ' +
        `outcome per row is unknown: ${batchShortfall.attempted.join(', ')}. A row that someone else re-queued or ` +
        'deleted concurrently also gives this warning and exit 1. Check their state before re-running.',
    );
  }
  // A skipped row exists only after an earlier row of its task failed or was
  // refused, and that row already makes the run exit 1, so skipped needs no
  // clause of its own (the runReplay specs for skipped rows pin the exit code).
  return refused.length > 0 || failed.length > 0 || batchShortfall ? 1 : 0;
}

export interface ReplayCliDeps {
  createPrisma: () => ReplayDb & { $disconnect(): Promise<void> };
  /** The environment the settings are read from. */
  env?: NodeJS.ProcessEnv;
  out?: Pick<Console, 'log' | 'error'>;
}

/**
 * The whole CLI behind main: parse, load the relay's settings, run, print,
 * disconnect. Returns the exit code; an unusable argument or setting throws.
 * Split from main so a test can check that the configured settings reach the
 * replay.
 *
 * Run it with the relay's environment (the same OUTBOX_RETENTION_HOURS and
 * OUTBOX_PUBLISH_TIMEOUT_MS): the retention refusal and the transaction
 * timeout are derived from them, and a shell with different values would
 * judge the rows against the wrong window. Only those two settings are read
 * (loadReplayConfig), so an unrelated bad variable does not stop a replay.
 * The exception is --force: a forced run applies no retention refusal and takes
 * no row lock, so it reads neither setting (a bad value does not abort it).
 */
export async function runReplayCli(argv: string[], deps: ReplayCliDeps): Promise<number> {
  const out = deps.out ?? console;
  if (argv.includes('--help') || argv.includes('-h')) {
    out.log(REPLAY_HELP);
    return 0;
  }

  const args = parseReplayArgs(argv);
  const config = loadReplayConfig(deps.env ?? process.env, {
    // --force skips the retention refusal and the row lock, so it needs
    // neither setting and does not parse them.
    skipRetention: args.skipRetention || args.force,
    skipPublishTimeout: args.force,
  });
  const prisma = deps.createPrisma();
  try {
    return await runReplay(prisma, args, out, {
      retentionHours: config.retentionHours,
      publishTimeoutMs: config.publishTimeoutMs,
    });
  } finally {
    await prisma.$disconnect();
  }
}

async function main(argv: string[]): Promise<number> {
  return runReplayCli(argv, { createPrisma: () => new PrismaClient() });
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error((err as Error).message);
      process.exit(1);
    });
}
