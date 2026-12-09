import { PrismaClient } from '@prisma/client';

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
re-index a task that was already deleted). By default a row is therefore
REFUSED when a later row for the same task and channel has already been sent,
and the reason is printed. --all replays the safe rows and lists the refused
ones. Pass --force to replay a refused row anyway, when you have checked that
its consumers can take it out of order. The exit code is 1 when any row was
refused or the arguments are wrong.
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

export async function replayDeadLettered(
  prisma: Pick<PrismaClient, 'outboxEvent'>,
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
  const replayable: string[] = [];

  for (const row of dead) {
    if (!options.force) {
      // A sent row after this one means consumers already saw a newer event of
      // the same task on this channel.
      const later = await prisma.outboxEvent.findFirst({
        where: {
          aggregateId: row.aggregateId,
          channel: row.channel,
          seq: { gt: row.seq },
          sentAt: { not: null },
        },
        select: { id: true },
        orderBy: { seq: 'asc' },
      });
      if (later) {
        refused.push({
          id: row.id,
          aggregateId: row.aggregateId,
          channel: row.channel,
          reason:
            `a later ${row.channel} event of task ${row.aggregateId} (row ${later.id}) was already sent, ` +
            'so replaying this one would deliver it out of order. Re-run with --force to replay it anyway.',
        });
        continue;
      }
    }
    replayable.push(row.id);
  }

  if (replayable.length === 0) return { replayed: 0, refused };

  const result = await prisma.outboxEvent.updateMany({
    where: { id: { in: replayable }, failedAt: { not: null } },
    data: { failedAt: null, attempts: 0, nextAttemptAt: null },
  });
  return { replayed: result.count, refused };
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(REPLAY_HELP);
    return 0;
  }

  const args = parseReplayArgs(argv);
  const prisma = new PrismaClient();
  try {
    const { replayed, refused } = await replayDeadLettered(prisma, args, { force: args.force });
    console.log(`Re-queued ${replayed} dead-lettered outbox row(s)`);
    for (const row of refused) {
      console.error(`Refused ${row.id}: ${row.reason}`);
    }
    return refused.length > 0 ? 1 : 0;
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
