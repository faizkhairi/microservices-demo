import { parseReplayArgs, replayDeadLettered } from './outbox-replay';

describe('parseReplayArgs', () => {
  it('accepts one row id', () => {
    expect(parseReplayArgs(['evt-1'])).toEqual({ id: 'evt-1' });
  });

  it('accepts --all', () => {
    expect(parseReplayArgs(['--all'])).toEqual({ all: true });
  });

  it.each([[[]], [['--all', 'evt-1']], [['a', 'b']]])('rejects %j', (argv) => {
    expect(() => parseReplayArgs(argv as string[])).toThrow();
  });
});

describe('replayDeadLettered', () => {
  const makePrisma = (count: number) => {
    const updateMany = jest.fn().mockResolvedValue({ count });
    return { prisma: { outboxEvent: { updateMany } } as any, updateMany };
  };

  it('clears the dead-letter state of one row, and only if it is dead-lettered', async () => {
    const { prisma, updateMany } = makePrisma(1);

    const count = await replayDeadLettered(prisma, { id: 'evt-1' });

    expect(count).toBe(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { failedAt: { not: null }, id: 'evt-1' },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
  });

  it('clears every dead-lettered row with --all', async () => {
    const { prisma, updateMany } = makePrisma(7);

    expect(await replayDeadLettered(prisma, { all: true })).toBe(7);
    expect(updateMany).toHaveBeenCalledWith({
      where: { failedAt: { not: null } },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
  });
});
