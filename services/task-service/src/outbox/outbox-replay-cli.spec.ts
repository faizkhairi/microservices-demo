import { replayTransactionTimeoutMs } from './outbox-config';
import { REPLAY_HELP, runReplayCli } from './outbox-replay';

/**
 * The CLI wiring: which settings reach the replay. A dropped or misnamed
 * setting must turn one of these red, because the replay itself is tested with
 * the settings passed in by hand.
 */
describe('runReplayCli', () => {
  const NOW = Date.now();
  const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000);

  const makeDeps = (env: NodeJS.ProcessEnv, createdHoursAgo = 25) => {
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(1) };
    const transaction = jest.fn(async (fn: (client: typeof tx) => Promise<unknown>, _options?: unknown) => fn(tx));
    const prisma = {
      outboxEvent: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'evt-1', aggregateId: 'task-1', channel: 'KAFKA', seq: 5n, createdAt: hoursAgo(createdHoursAgo) },
          ]),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
      },
      $transaction: transaction,
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };
    const out = { log: jest.fn(), error: jest.fn() };
    const createPrisma = jest.fn(() => prisma as any);
    return { deps: { createPrisma, env, out }, prisma, out, createPrisma, transaction, tx };
  };

  it('refuses a row older than the configured OUTBOX_RETENTION_HOURS', async () => {
    const { deps, out, tx } = makeDeps({ OUTBOX_RETENTION_HOURS: '24' }, 25);

    const code = await runReplayCli(['evt-1'], deps);

    expect(code).toBe(1);
    expect(out.error).toHaveBeenCalledWith(expect.stringContaining('retention window of 24 h'));
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('uses the default retention (168 h) when the variable is unset, so a 25 h old row is replayed', async () => {
    const { deps, tx } = makeDeps({}, 25);

    const code = await runReplayCli(['evt-1'], deps);

    expect(code).toBe(0);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('derives the transaction timeout from OUTBOX_PUBLISH_TIMEOUT_MS', async () => {
    const { deps, transaction } = makeDeps({ OUTBOX_PUBLISH_TIMEOUT_MS: '120000' }, 1);

    await runReplayCli(['evt-1'], deps);

    expect((transaction.mock.calls[0][1] as { timeout: number }).timeout).toBe(
      replayTransactionTimeoutMs({ publishTimeoutMs: 120_000 }),
    );
  });

  it('prints the help without opening a database connection', async () => {
    const { deps, out, createPrisma } = makeDeps({});

    const code = await runReplayCli(['--help'], deps);

    expect(code).toBe(0);
    expect(out.log).toHaveBeenCalledWith(REPLAY_HELP);
    expect(createPrisma).not.toHaveBeenCalled();
  });

  it('disconnects after a run, and also when the run throws', async () => {
    const ok = makeDeps({}, 1);
    await runReplayCli(['evt-1'], ok.deps);
    expect(ok.prisma.$disconnect).toHaveBeenCalledTimes(1);

    const broken = makeDeps({}, 1);
    broken.prisma.outboxEvent.findMany.mockRejectedValueOnce(new Error('db down'));
    await expect(runReplayCli(['evt-1'], broken.deps)).rejects.toThrow('db down');
    expect(broken.prisma.$disconnect).toHaveBeenCalledTimes(1);
  });
});
