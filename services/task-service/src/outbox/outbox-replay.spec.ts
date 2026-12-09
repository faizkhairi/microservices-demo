import { REPLAY_HELP, parseReplayArgs, replayDeadLettered } from './outbox-replay';

describe('parseReplayArgs', () => {
  it('accepts one row id', () => {
    expect(parseReplayArgs(['evt-1'])).toEqual({ id: 'evt-1', force: false });
  });

  it('accepts --all', () => {
    expect(parseReplayArgs(['--all'])).toEqual({ all: true, force: false });
  });

  it('accepts --force with either target', () => {
    expect(parseReplayArgs(['evt-1', '--force'])).toEqual({ id: 'evt-1', force: true });
    expect(parseReplayArgs(['--force', '--all'])).toEqual({ all: true, force: true });
  });

  it.each([[[]], [['--all', 'evt-1']], [['a', 'b']], [['--force']], [['--frce', 'evt-1']]])(
    'rejects %j',
    (argv) => {
      expect(() => parseReplayArgs(argv as string[])).toThrow();
    },
  );

  it('documents the ordering guard and --force in the help text', () => {
    expect(REPLAY_HELP).toContain('--force');
    expect(REPLAY_HELP).toMatch(/later/i);
    expect(REPLAY_HELP).toMatch(/order/i);
  });
});

describe('replayDeadLettered', () => {
  type Dead = { id: string; aggregateId: string; channel: string; seq: bigint };

  /**
   * `sentLater` lists the dead rows that have a later row, for the same task
   * and channel, that was already published.
   */
  const makePrisma = (dead: Dead[], sentLater: string[] = []) => {
    const findMany = jest.fn().mockResolvedValue(dead);
    const findFirst = jest.fn(async ({ where }: any) => {
      // The query asks for a sent row after the dead row, so find the dead row
      // it was asked about by task, channel and sequence.
      const row = dead.find(
        (d) =>
          d.aggregateId === where.aggregateId &&
          d.channel === where.channel &&
          d.seq === where.seq.gt,
      );
      return row && sentLater.includes(row.id) ? { id: `later-of-${row.id}`, seq: where.seq.gt + 1n } : null;
    });
    const updateMany = jest.fn(async ({ where }: any) => ({
      count: where.id?.in ? where.id.in.length : dead.length,
    }));
    return { prisma: { outboxEvent: { findMany, findFirst, updateMany } } as any, findMany, findFirst, updateMany };
  };

  const dead = (id: string, aggregateId: string, seq: number): Dead => ({
    id,
    aggregateId,
    channel: 'KAFKA',
    seq: BigInt(seq),
  });

  it('re-queues a dead-lettered row when no later row of that task was sent', async () => {
    const { prisma, updateMany, findFirst } = makePrisma([dead('evt-1', 'task-1', 5)]);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: false });

    expect(result.replayed).toBe(1);
    expect(result.refused).toEqual([]);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          aggregateId: 'task-1',
          channel: 'KAFKA',
          seq: { gt: 5n },
          sentAt: { not: null },
        }),
      }),
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['evt-1'] }, failedAt: { not: null } },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
  });

  it('refuses a row whose later sibling was already sent, and says why', async () => {
    const { prisma, updateMany } = makePrisma([dead('evt-1', 'task-1', 5)], ['evt-1']);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: false });

    expect(result.replayed).toBe(0);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0]).toMatchObject({ id: 'evt-1', aggregateId: 'task-1' });
    expect(result.refused[0].reason).toMatch(/later/i);
    expect(result.refused[0].reason).toMatch(/--force/);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('with --all, replays the safe rows and refuses only the unsafe ones', async () => {
    const { prisma, updateMany } = makePrisma(
      [dead('evt-1', 'task-1', 5), dead('evt-2', 'task-2', 6)],
      ['evt-1'],
    );

    const result = await replayDeadLettered(prisma, { all: true }, { force: false });

    expect(result.replayed).toBe(1);
    expect(result.refused.map((r) => r.id)).toEqual(['evt-1']);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['evt-2'] }, failedAt: { not: null } },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
  });

  it('replays a row anyway with --force, without running the check', async () => {
    const { prisma, updateMany, findFirst } = makePrisma([dead('evt-1', 'task-1', 5)], ['evt-1']);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: true });

    expect(result.replayed).toBe(1);
    expect(result.refused).toEqual([]);
    expect(findFirst).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('does nothing when no matching row is dead-lettered', async () => {
    const { prisma, updateMany } = makePrisma([]);

    const result = await replayDeadLettered(prisma, { id: 'missing' }, { force: false });

    expect(result).toEqual({ replayed: 0, refused: [] });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
