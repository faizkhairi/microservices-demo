import { PrismaClient } from '@prisma/client';

type ReplayDb = Pick<PrismaClient, 'outboxEvent' | '$executeRaw'>;

export const REPLAY_HELP = `Put dead-lettered outbox rows back in the queue.

Usage (inside the running container, or any shell with DATABASE_URL set):
  node dist/outbox/outbox-replay.js <row id> [--force]
  node dist/outbox/outbox-replay.js --all [--force]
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
and the reason is printed. The check and the re-queue are one SQL statement,
so a later row sent while the command runs cannot slip past it; if that
happens the row is reported as refused (raced) and left dead-lettered.
--all replays the safe rows and lists the refused ones. Pass --force to
replay a refused row anyway, when you have checked that its consumers can
take it out of order. BULLMQ rows skip the check: order does not matter
there, because jobs are deduplicated by their job id. The exit code is 1 when
any row was refused or the arguments are wrong.
`;

export type ReplayTarget = { id: string } | { all: true };
export type ReplayArgs = ReplayTarget & { force: boolean };

export interface ReplayOptions {
  force: boolean;
}

export interface RefusedRow {
  id: string;
  aggregateId: string;
  channel: string;
  reason: string;
}

export interface ReplayResult {
  replayed: number;
  refused: RefusedRow[];
}

export function parseReplayArgs(argv: string[]): ReplayArgs {
  const flags = argv.filter((arg) => arg.startsWith('--'));
  const unknown = flags.filter((flag) => flag !== '--all' && flag !== '--force');
  if (unknown.length > 0) {
    throw new Error(`Unknown option ${unknown.join(', ')}. Use --help for usage.`);
  }

  const all = flags.includes('--all');
  const force = flags.includes('--force');
  const ids = argv.filter((arg) => !arg.startsWith('--'));

  if (all && ids.length > 0) {
    throw new Error('Pass either a row id or --all, not both');
  }
  if (all) return { all: true, force };
  if (ids.length === 1) return { id: ids[0], force };
  throw new Error('Usage: outbox-replay <row id> | --all [--force]. Use --help for details.');
}

/**
 * Re-queues one dead-lettered row, unless a later row of the same task and
 * channel has been sent. The check and the update are one statement, so the
 * answer cannot go stale between them: a relay publishing a later row of the
 * task at that moment either commits first (this updates nothing) or after
 * (the row was legitimately re-queued first). Returns the number of rows
 * changed: 0 means refused, raced, or no longer dead-lettered.
 *
 * It resets the same columns as the unconditional path: failedAt, attempts and
 * nextAttemptAt (null means due now).
 */
async function requeueUnlessLaterSent(prisma: ReplayDb, id: string): Promise<number> {
  return prisma.$executeRaw`
    UPDATE "outbox_events" AS o
    SET "failedAt" = NULL, "attempts" = 0, "nextAttemptAt" = NULL
    WHERE o."id" = ${id}
      AND o."failedAt" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "outbox_events" l
        WHERE l."aggregateId" = o."aggregateId"
          AND l."channel" = o."channel"
          AND l."seq" > o."seq"
          AND l."sentAt" IS NOT NULL
      )`;
}

async function explainRefusal(
  prisma: ReplayDb,
  row: { id: string; aggregateId: string; channel: string; seq: bigint },
): Promise<RefusedRow> {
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
  const reason = later
    ? `a later ${row.channel} event of task ${row.aggregateId} (row ${later.id}) was already sent, ` +
      'so replaying this one would deliver it out of order. Re-run with --force to replay it anyway.'
    : 'it was not re-queued: it is no longer dead-lettered, or a later event of the task was sent at the ' +
      'same moment (raced). Nothing was changed; check the row and re-run if it is still dead-lettered.';
  return { id: row.id, aggregateId: row.aggregateId, channel: row.channel, reason };
}

export async function replayDeadLettered(
  prisma: ReplayDb,
  target: ReplayTarget,
  options: ReplayOptions = { force: false },
): Promise<ReplayResult> {
  const dead = await prisma.outboxEvent.findMany({
    where: {
      failedAt: { not: null },
      ...('id' in target ? { id: target.id } : {}),
    },
    select: { id: true, aggregateId: true, channel: true, seq: true },
    orderBy: { seq: 'asc' },
  });

  const refused: RefusedRow[] = [];
  const unconditional: string[] = [];
  let replayed = 0;

  for (const row of dead) {
    // --force replays regardless. BULLMQ rows are not order-sensitive (jobs are
    // deduplicated by jobId), so the guard does not apply to them.
    if (options.force || row.channel === 'BULLMQ') {
      unconditional.push(row.id);
      continue;
    }
    const changed = await requeueUnlessLaterSent(prisma, row.id);
    if (changed > 0) {
      replayed += changed;
    } else {
      refused.push(await explainRefusal(prisma, row));
    }
  }

  if (unconditional.length > 0) {
    const result = await prisma.outboxEvent.updateMany({
      where: { id: { in: unconditional }, failedAt: { not: null } },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
    replayed += result.count;
  }
  return { replayed, refused };
}

/** Runs a replay, prints the outcome, and returns the process exit code. */
export async function runReplay(
  prisma: ReplayDb,
  args: ReplayArgs,
  out: Pick<Console, 'log' | 'error'> = console,
): Promise<number> {
  const { replayed, refused } = await replayDeadLettered(prisma, args, { force: args.force });
  out.log(`Re-queued ${replayed} dead-lettered outbox row(s)`);
  for (const row of refused) {
    out.error(`Refused ${row.id}: ${row.reason}`);
  }
  return refused.length > 0 ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(REPLAY_HELP);
    return 0;
  }

  const args = parseReplayArgs(argv);
  const prisma = new PrismaClient();
  try {
    return await runReplay(prisma, args);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error((err as Error).message);
      process.exit(1);
    });
}
