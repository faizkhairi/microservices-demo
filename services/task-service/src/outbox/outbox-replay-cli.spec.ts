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

  describe('only the settings the replay needs', () => {
    it('is not aborted by an unrelated bad relay setting', async () => {
      const { deps, tx } = makeDeps({ OUTBOX_BATCH_SIZE: '0', OUTBOX_MAX_ATTEMPTS: 'abc', OUTBOX_POLL_INTERVAL_MS: '5' }, 1);

      await expect(runReplayCli(['evt-1'], deps)).resolves.toBe(0);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('still rejects a bad OUTBOX_RETENTION_HOURS, naming only that variable', async () => {
      const { deps, createPrisma } = makeDeps({ OUTBOX_RETENTION_HOURS: 'soon', OUTBOX_BATCH_SIZE: '0' });

      const error = await runReplayCli(['evt-1'], deps).catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('OUTBOX_RETENTION_HOURS');
      expect((error as Error).message).not.toContain('OUTBOX_BATCH_SIZE');
      expect(createPrisma).not.toHaveBeenCalled();
    });

    it('still rejects a bad OUTBOX_PUBLISH_TIMEOUT_MS', async () => {
      const { deps } = makeDeps({ OUTBOX_PUBLISH_TIMEOUT_MS: '0' });

      await expect(runReplayCli(['evt-1'], deps)).rejects.toThrow('OUTBOX_PUBLISH_TIMEOUT_MS');
    });
  });

  describe('--force', () => {
    it('does not read OUTBOX_RETENTION_HOURS, so a bad value does not abort it (the help says --force skips both checks)', async () => {
      const { deps, prisma } = makeDeps({ OUTBOX_RETENTION_HOURS: 'soon' }, 500);
      prisma.outboxEvent.updateMany.mockResolvedValue({ count: 1 });

      await expect(runReplayCli(['evt-1', '--force'], deps)).resolves.toBe(0);
      expect(prisma.outboxEvent.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('--force and the publish timeout', () => {
    it('does not read OUTBOX_PUBLISH_TIMEOUT_MS either: a forced run takes no row lock, so it is unused', async () => {
      const { deps, prisma } = makeDeps({ OUTBOX_PUBLISH_TIMEOUT_MS: '0', OUTBOX_RETENTION_HOURS: 'soon' }, 500);
      prisma.outboxEvent.updateMany.mockResolvedValue({ count: 1 });

      await expect(runReplayCli(['evt-1', '--force'], deps)).resolves.toBe(0);
    });

    it('still reads it without --force, and a bad value aborts', async () => {
      const { deps } = makeDeps({ OUTBOX_PUBLISH_TIMEOUT_MS: '0' });

      await expect(runReplayCli(['evt-1', '--skip-retention'], deps)).rejects.toThrow('OUTBOX_PUBLISH_TIMEOUT_MS');
    });
  });

  describe('--skip-retention', () => {
    it('replays a row older than the window, keeping the ordering check', async () => {
      const { deps, tx, out } = makeDeps({ OUTBOX_RETENTION_HOURS: '24' }, 25);

      const code = await runReplayCli(['evt-1', '--skip-retention'], deps);

      expect(code).toBe(0);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(out.error).not.toHaveBeenCalled();
    });

    it('still refuses a row that has a later sent row', async () => {
      const { deps, tx, out } = makeDeps({ OUTBOX_RETENTION_HOURS: '24' }, 25);
      tx.$executeRaw.mockResolvedValueOnce(0);

      const code = await runReplayCli(['evt-1', '--skip-retention'], deps);

      expect(code).toBe(1);
      expect(out.error).toHaveBeenCalledWith(expect.stringContaining('Refused evt-1'));
    });

    it('does not read OUTBOX_RETENTION_HOURS, so a bad value does not abort it', async () => {
      const { deps } = makeDeps({ OUTBOX_RETENTION_HOURS: 'soon' }, 25);

      await expect(runReplayCli(['evt-1', '--skip-retention'], deps)).resolves.toBe(0);
    });

    it('is documented in the help, with the relay environment note', () => {
      expect(REPLAY_HELP).toContain('--skip-retention');
      expect(REPLAY_HELP).toMatch(/same environment as the relay|relay's environment/i);
    });
  });
});
