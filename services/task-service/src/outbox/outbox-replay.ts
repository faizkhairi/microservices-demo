import { PrismaClient } from '@prisma/client';

/**
 * Puts dead-lettered outbox rows back in the queue.
 *
 *   npm run outbox:replay -- <row id>
 *   npm run outbox:replay -- --all
 *
 * It clears failedAt, attempts and nextAttemptAt, so the relay treats the row
 * as new. lastError is kept for inspection. Only dead-lettered rows are
 * touched: a row that is pending or already sent is left alone.
 */
export type ReplayTarget = { id: string } | { all: true };

export function parseReplayArgs(argv: string[]): ReplayTarget {
  const all = argv.includes('--all');
  const ids = argv.filter((arg) => !arg.startsWith('--'));

  if (all && ids.length > 0) {
    throw new Error('Pass either a row id or --all, not both');
  }
  if (all) return { all: true };
  if (ids.length === 1) return { id: ids[0] };
  throw new Error('Usage: outbox:replay <row id> | --all');
}

export async function replayDeadLettered(
  prisma: Pick<PrismaClient, 'outboxEvent'>,
  target: ReplayTarget,
): Promise<number> {
  const result = await prisma.outboxEvent.updateMany({
    where: {
      failedAt: { not: null },
      ...('id' in target ? { id: target.id } : {}),
    },
    data: { failedAt: null, attempts: 0, nextAttemptAt: null },
  });
  return result.count;
}

async function main(argv: string[]): Promise<void> {
  const target = parseReplayArgs(argv);
  const prisma = new PrismaClient();
  try {
    const count = await replayDeadLettered(prisma, target);
    console.log(`Re-queued ${count} dead-lettered outbox row(s)`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
