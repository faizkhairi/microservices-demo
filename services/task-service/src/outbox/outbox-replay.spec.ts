import { replayTransactionTimeoutMs } from './outbox-config';
import { REPLAY_HELP, ReplayOptions, parseReplayArgs, replayDeadLettered, runReplay } from './outbox-replay';

/** The settings the CLI loads from the relay's config. */
const SETTINGS = { retentionHours: null, publishTimeoutMs: 5000 };
const opts = (o: Partial<ReplayOptions> = {}): ReplayOptions => ({ force: false, ...SETTINGS, ...o });

describe('parseReplayArgs', () => {
  it('accepts one row id', () => {
    expect(parseReplayArgs(['evt-1'])).toEqual({ id: 'evt-1', force: false, skipRetention: false });
  });

  it('accepts --all', () => {
    expect(parseReplayArgs(['--all'])).toEqual({ all: true, force: false, skipRetention: false });
  });

  it('accepts --force with either target', () => {
    expect(parseReplayArgs(['evt-1', '--force'])).toEqual({ id: 'evt-1', force: true, skipRetention: false });
    expect(parseReplayArgs(['--force', '--all'])).toEqual({ all: true, force: true, skipRetention: false });
  });

  it.each([[[]], [['--all', 'evt-1']], [['a', 'b']], [['--force']], [['--frce', 'evt-1']]])(
    'rejects %j',
    (argv) => {
      expect(() => parseReplayArgs(argv as string[])).toThrow();
    },
  );

  it('accepts --skip-retention with either target, and rejects it alone', () => {
    expect(parseReplayArgs(['evt-1', '--skip-retention'])).toEqual({ id: 'evt-1', force: false, skipRetention: true });
    expect(parseReplayArgs(['--all', '--skip-retention', '--force'])).toEqual({ all: true, force: true, skipRetention: true });
    expect(() => parseReplayArgs(['--skip-retention'])).toThrow();
  });

  it('documents the ordering guard and --force in the help text', () => {
    expect(REPLAY_HELP).toContain('--force');
    expect(REPLAY_HELP).toMatch(/later/i);
    expect(REPLAY_HELP).toMatch(/order/i);
  });

  it('says in the help text that BULLMQ rows skip the ordering check', () => {
    expect(REPLAY_HELP).toMatch(/BULLMQ rows skip the check/);
    expect(REPLAY_HELP).toMatch(/notification jobs are\s+independent/i);
    expect(REPLAY_HELP).toMatch(/late\s+delivery is harmless/i);
  });

  it('ties each hold-back clause in the help text to its own case', () => {
    // Case 1: refused because no longer dead-lettered -> does NOT hold back.
    expect(REPLAY_HELP).toMatch(
      /refused because it is no\s+longer\s+dead-lettered\s*\([^)]*\)\s+does\s+not\s+hold\s+back\s+later\s+rows/i,
    );
    // Case 2: still dead-lettered and its blocker cannot be found -> DOES hold back.
    expect(REPLAY_HELP).toMatch(
      /still\s+dead-lettered\s+and\s+its\s+blocker\s+cannot\s+be\s+found\s*\(purged\s+or\s+deleted\s+meanwhile\)\s+does\s+hold\s+back\s+later\s+rows/i,
    );
    expect(REPLAY_HELP).not.toMatch(/purged by retention/i);
  });

  it('does not say in the help text that every refused row stays dead-lettered', () => {
    expect(REPLAY_HELP).not.toMatch(/stays\s+dead-lettered\s+and\s+is\s+reported\s+as\s+refused/i);
    expect(REPLAY_HELP).toMatch(/not re-queued is reported as\s+refused/i);
    expect(REPLAY_HELP).toMatch(/unless\s+someone\s+else\s+already\s+changed\s+it/i);
  });

  it('says in the help text that --all replays the rows dead-lettered when it read them', () => {
    expect(REPLAY_HELP).toMatch(/--all replays the rows that were dead-lettered when it read\s+them/i);
    expect(REPLAY_HELP).toMatch(/dead-lettered while the run is going is left for the next\s+run/i);
  });

  it('says in the help text that a row older than the retention window is refused', () => {
    expect(REPLAY_HELP).toMatch(/OUTBOX_RETENTION_HOURS/);
    expect(REPLAY_HELP).toMatch(/created before that window is refused/i);
  });

  it('says in the help text what skipped rows and a batch shortfall mean', () => {
    expect(REPLAY_HELP).toMatch(/skipped/i);
    expect(REPLAY_HELP).toMatch(/same\s+task/i);
    expect(REPLAY_HELP).toMatch(/failed or was\s+refused/i);
    expect(REPLAY_HELP).toMatch(/shortfall|fewer rows/i);
    expect(REPLAY_HELP).toMatch(/outcome per row is\s+unknown/i);
    expect(REPLAY_HELP).toMatch(/may be\s+unchanged/i);
  });

  it('says in the help text that --force reads neither OUTBOX_RETENTION_HOURS nor OUTBOX_PUBLISH_TIMEOUT_MS', () => {
    expect(REPLAY_HELP).toMatch(/--force[^.]*reads\s+neither\s+OUTBOX_RETENTION_HOURS\s+nor\s+OUTBOX_PUBLISH_TIMEOUT_MS/i);
  });

  it('says that BULLMQ dedup by job id depends on job retention', () => {
    expect(REPLAY_HELP).toMatch(/job id/i);
    expect(REPLAY_HELP).toMatch(/removeOnComplete/);
    expect(REPLAY_HELP).not.toMatch(/order does not matter/i);
  });

  it('says that the check locks the later rows first and waits for an in-flight publish', () => {
    expect(REPLAY_HELP).toMatch(/locks the\s+later rows/i);
    expect(REPLAY_HELP).toMatch(/in flight/i);
    expect(REPLAY_HELP).not.toMatch(/raced|one SQL statement/i);
  });
});

describe('replayDeadLettered', () => {
  type Dead = { id: string; aggregateId: string; channel: string; seq: bigint };

  /**
   * `sentLater` lists the dead rows that have a later row, for the same task
   * and channel, that was already published. The mocked $executeRaw stands in
   * for the database: it changes nothing (returns 0) for those rows and one
   * row for every other id, which is what the conditional UPDATE does.
   */
  const makePrisma = (
    dead: Dead[],
    sentLater: string[] = [],
    stillDead: string[] = dead.map((d) => d.id),
  ) => {
    const findMany = jest.fn().mockResolvedValue(dead);
    const findFirst = jest.fn(async ({ where }: any) => {
      // The re-read of the row itself (is it still dead-lettered?), by id. It
      // answers only when the query carries failedAt { not: null }, as the
      // database would: a query without that filter finds a row that is not
      // dead-lettered too, so it answers for every row that exists.
      if (typeof where.id === 'string') {
        const filtersDead = where.failedAt?.not === null;
        return filtersDead ? (stillDead.includes(where.id) ? { id: where.id } : null) : { id: where.id };
      }
      // The reason lookup asks for a sent row after the dead row, so find the
      // dead row it was asked about by task, channel and sequence.
      const row = dead.find(
        (d) =>
          d.aggregateId === where.aggregateId &&
          d.channel === where.channel &&
          d.seq === where.seq.gt,
      );
      return row && sentLater.includes(row.id) ? { id: `later-of-${row.id}`, seq: where.seq.gt + 1n } : null;
    });
    const updateMany = jest.fn(async ({ where }: any) => ({ count: where.id.in.length }));
    const executeRaw = jest.fn(async (_strings: TemplateStringsArray, id: string) => (sentLater.includes(id) ? 0 : 1));
    // The row lock on the later rows of the task (FOR UPDATE, no SKIP LOCKED).
    const queryRaw = jest.fn(async (..._args: unknown[]) => []);
    // The raw statements run only on the transaction client: the top-level
    // client has no $executeRaw or $queryRaw, so a statement run outside the
    // transaction would throw.
    const tx = { $queryRaw: queryRaw, $executeRaw: executeRaw };
    const transaction = jest.fn(async (fn: (client: typeof tx) => Promise<unknown>, _options?: unknown) => fn(tx));
    return {
      prisma: { outboxEvent: { findMany, findFirst, updateMany }, $transaction: transaction } as any,
      findMany,
      findFirst,
      updateMany,
      executeRaw,
      queryRaw,
      transaction,
    };
  };

  const dead = (id: string, aggregateId: string, seq: number, channel = 'KAFKA'): Dead => ({
    id,
    aggregateId,
    channel,
    seq: BigInt(seq),
  });

  it('re-queues a dead-lettered row with one conditional statement when no later row of that task was sent', async () => {
    const { prisma, executeRaw, updateMany } = makePrisma([dead('evt-1', 'task-1', 5)]);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(result.replayed).toBe(1);
    expect(result.refused).toEqual([]);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, id] = executeRaw.mock.calls[0];
    expect(id).toBe('evt-1');
    const sql = strings.join('?').replace(/\s+/g, ' ');
    expect(sql).toContain('UPDATE "outbox_events" AS o');
    expect(sql).toContain('SET "failedAt" = NULL, "attempts" = 0, "nextAttemptAt" = NULL');
    expect(sql).toContain('o."failedAt" IS NOT NULL');
    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain('l."aggregateId" = o."aggregateId"');
    expect(sql).toContain('l."channel" = o."channel"');
    expect(sql).toContain('l."seq" > o."seq"');
    expect(sql).toContain('l."sentAt" IS NOT NULL');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('locks the later rows of the task (FOR UPDATE, no SKIP LOCKED) before the UPDATE, in one transaction', async () => {
    // The relay holds the row lock of an in-flight later row and sets sentAt
    // only at commit, so the UPDATE alone cannot see it under READ COMMITTED.
    // The lock read waits for that commit; the UPDATE then has a fresh snapshot.
    const { prisma, executeRaw, queryRaw, transaction } = makePrisma([dead('evt-1', 'task-1', 5)]);

    await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [lockStrings, ...lockParams] = queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const lockSql = lockStrings.join('?').replace(/\s+/g, ' ');
    expect(lockSql).toContain('FROM "outbox_events"');
    expect(lockSql).toContain('"aggregateId" =');
    expect(lockSql).toContain('"channel" =');
    expect(lockSql).toContain('"seq" >');
    // Only unsent rows are locked: a row already sent is visible to the UPDATE
    // without a lock, and locking it would block the relay's purge for nothing.
    expect(lockSql).toContain('"sentAt" IS NULL');
    expect(lockSql).toMatch(/FOR UPDATE\s*$/);
    expect(lockSql).not.toMatch(/SKIP LOCKED/i);
    expect(lockParams).toEqual(['task-1', 'KAFKA', 5n]);
    // Lock first, then the UPDATE, both inside the one transaction.
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(executeRaw.mock.invocationCallOrder[0]);
  });

  it('runs the transaction under READ COMMITTED, so the UPDATE takes a fresh snapshot after the lock wait', async () => {
    const { prisma, transaction } = makePrisma([dead('evt-1', 'task-1', 5)]);

    await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(transaction.mock.calls[0][1]).toEqual(expect.objectContaining({ isolationLevel: 'ReadCommitted' }));
  });

  it('does not run the UPDATE or the lock outside a transaction', async () => {
    const { prisma, transaction } = makePrisma([dead('evt-1', 'task-1', 5)]);
    const outside = jest.fn();
    prisma.$executeRaw = outside;
    prisma.$queryRaw = outside;

    await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(outside).not.toHaveBeenCalled();
  });

  it('refuses a row whose later sibling was already sent, and says why', async () => {
    const { prisma } = makePrisma([dead('evt-1', 'task-1', 5)], ['evt-1']);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(result.replayed).toBe(0);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0]).toMatchObject({ id: 'evt-1', aggregateId: 'task-1' });
    expect(result.refused[0].reason).toMatch(/later/i);
    expect(result.refused[0].reason).toContain('later-of-evt-1');
    expect(result.refused[0].reason).toMatch(/--force/);
  });

  it('says a count of 0 with no later sent row and the row gone from the dead-letter set means it is no longer dead-lettered', async () => {
    // findMany saw the row dead-lettered. By the time of the UPDATE it was
    // re-queued or deleted by someone else, so the statement matched nothing
    // and the re-read of the row finds it no longer dead-lettered. (A row that
    // is still dead with its blocker purged is the blocking case further down.)
    const { prisma, executeRaw, findFirst } = makePrisma([dead('evt-1', 'task-1', 5)], [], []);
    executeRaw.mockResolvedValueOnce(0);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(result.replayed).toBe(0);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0].id).toBe('evt-1');
    expect(result.refused[0].reason).toMatch(/no longer dead-lettered/i);
    expect(result.refused[0].reason).not.toMatch(/purged|still dead-lettered/i);
    expect(result.refused[0].reason).toMatch(/nothing was changed/i);
    expect(result.refused[0].reason).not.toMatch(/raced|same moment/i);
    // The row's own state is read first; a row that is gone needs no later-row lookup.
    expect(findFirst.mock.calls.filter((c) => typeof c[0].where.id === 'string')).toHaveLength(1);
    expect(findFirst.mock.calls.filter((c) => c[0].where.seq?.gt !== undefined)).toHaveLength(0);
  });

  it('refuses the row and blames the later row when that row commits during the lock wait', async () => {
    // The relay is publishing a later row and holds its lock; sentAt is still
    // null. The lock read resolves only after that relay commits (the mock
    // marks the later row as sent first), so only a UPDATE that runs after the
    // lock read sees it. An UPDATE that ran before the lock read would
    // re-queue the row: sentLater is still empty at that point.
    const sentLater: string[] = [];
    const { prisma, queryRaw, executeRaw, findFirst } = makePrisma([dead('evt-1', 'task-1', 5)], sentLater);
    queryRaw.mockImplementationOnce(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      sentLater.push('evt-1');
      return [];
    });

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false }));

    expect(result.replayed).toBe(0);
    expect(await executeRaw.mock.results[0].value).toBe(0);
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(executeRaw.mock.invocationCallOrder[0]);
    const reasonLookup = findFirst.mock.calls.findIndex((c) => c[0].where.seq?.gt !== undefined);
    expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[reasonLookup]);
    expect(result.refused[0].reason).toContain('later-of-evt-1');
    expect(result.refused[0].reason).toMatch(/already sent/i);
  });

  it('with --all, replays the safe rows and refuses only the unsafe ones', async () => {
    const { prisma, executeRaw } = makePrisma(
      [dead('evt-1', 'task-1', 5), dead('evt-2', 'task-2', 6)],
      ['evt-1'],
    );

    const result = await replayDeadLettered(prisma, { all: true }, opts({ force: false }));

    expect(result.replayed).toBe(1);
    expect(result.refused.map((r) => r.id)).toEqual(['evt-1']);
    expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-1', 'evt-2']);
  });

  it('replays a row anyway with --force, with the unconditional update and no check', async () => {
    const { prisma, updateMany, findFirst, executeRaw } = makePrisma([dead('evt-1', 'task-1', 5)], ['evt-1']);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: true }));

    expect(result.replayed).toBe(1);
    expect(result.refused).toEqual([]);
    expect(findFirst).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['evt-1'] }, failedAt: { not: null } },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
  });

  it('skips the ordering guard for a BULLMQ row, even when a later row was sent (jobs dedupe by jobId)', async () => {
    const { prisma, executeRaw, findFirst, updateMany } = makePrisma(
      [dead('job-1', 'task-1', 5, 'BULLMQ')],
      ['job-1'],
    );

    const result = await replayDeadLettered(prisma, { id: 'job-1' }, opts({ force: false }));

    expect(result).toEqual({ replayed: 1, replayedIds: ['job-1'], refused: [], failed: [], skipped: [] });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['job-1'] }, failedAt: { not: null } },
      data: { failedAt: null, attempts: 0, nextAttemptAt: null },
    });
  });

  it('with --all, guards the KAFKA rows and replays the BULLMQ rows without the check', async () => {
    const { prisma, executeRaw, updateMany } = makePrisma(
      [dead('evt-1', 'task-1', 5), dead('job-1', 'task-1', 6, 'BULLMQ'), dead('evt-2', 'task-2', 7)],
      ['evt-1', 'job-1'],
    );

    const result = await replayDeadLettered(prisma, { all: true }, opts({ force: false }));

    expect(result.replayed).toBe(2);
    expect(result.refused.map((r) => r.id)).toEqual(['evt-1']);
    expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-1', 'evt-2']);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['job-1'] }, failedAt: { not: null } } }));
  });

  describe('retention window', () => {
    // Sent rows are purged once they are older than retentionHours, so a dead
    // row older than that may have had its later siblings purged already, and
    // the ordering check would find nothing to refuse on.
    const NOW = new Date('2026-12-09T12:00:00.000Z');
    const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
    const aged = (id: string, ageHours: number, channel = 'KAFKA') => ({
      ...dead(id, 'task-1', 5, channel),
      createdAt: hoursAgo(ageHours),
    });

    it('refuses, without --force, a KAFKA row older than the retention window, with a clear reason', async () => {
      const { prisma, transaction, updateMany } = makePrisma([aged('evt-1', 169)]);

      const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false, retentionHours: 168, now: NOW }));

      expect(result.replayed).toBe(0);
      expect(result.refused).toHaveLength(1);
      expect(result.refused[0].id).toBe('evt-1');
      expect(result.refused[0].reason).toMatch(/older than the retention window of 168 h/);
      expect(result.refused[0].reason).toMatch(/purged/i);
      expect(result.refused[0].reason).toMatch(/--force/);
      expect(transaction).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('runs the ordering check as usual for a row inside the window', async () => {
      const { prisma, executeRaw } = makePrisma([aged('evt-1', 167)]);

      const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false, retentionHours: 168, now: NOW }));

      expect(result.replayed).toBe(1);
      expect(executeRaw).toHaveBeenCalledTimes(1);
    });

    it('treats a row exactly at the window edge as inside it', async () => {
      const { prisma } = makePrisma([aged('evt-1', 168)]);

      const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false, retentionHours: 168, now: NOW }));

      expect(result.replayed).toBe(1);
    });

    it('replays an old row with --force', async () => {
      const { prisma, updateMany } = makePrisma([aged('evt-1', 500)]);

      const result = await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: true, retentionHours: 168, now: NOW }));

      expect(result).toEqual({ replayed: 1, replayedIds: ['evt-1'], refused: [], failed: [], skipped: [] });
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('does not apply the window to a BULLMQ row, which skips the guard', async () => {
      const { prisma, updateMany } = makePrisma([aged('job-1', 500, 'BULLMQ')]);

      const result = await replayDeadLettered(prisma, { id: 'job-1' }, opts({ force: false, retentionHours: 168, now: NOW }));

      expect(result).toEqual({ replayed: 1, replayedIds: ['job-1'], refused: [], failed: [], skipped: [] });
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('with --all, refuses only the old rows', async () => {
      const { prisma, executeRaw } = makePrisma([aged('evt-old', 200), { ...aged('evt-new', 1), aggregateId: 'task-2' }]);

      const result = await replayDeadLettered(prisma, { all: true }, opts({ force: false, retentionHours: 168, now: NOW }));

      expect(result.replayed).toBe(1);
      expect(result.refused.map((r) => r.id)).toEqual(['evt-old']);
      expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-new']);
    });

    it('skips a later row of the same task after a row refused for age, so it is not sent ahead of it', async () => {
      // A (seq 5) is refused for age. If B (seq 6, same task) were replayed and
      // sent, A could then only be replayed out of order.
      const { prisma, executeRaw } = makePrisma([aged('evt-A', 200), { ...aged('evt-B', 1), seq: 6n }]);

      const result = await replayDeadLettered(prisma, { all: true }, opts({ retentionHours: 168, now: NOW }));

      expect(result.refused.map((r) => r.id)).toEqual(['evt-A']);
      expect(result.skipped).toEqual([
        expect.objectContaining({ id: 'evt-B', reason: expect.stringMatching(/evt-A.*refused/) }),
      ]);
      expect(result.replayedIds).toEqual([]);
      expect(executeRaw).not.toHaveBeenCalled();
    });

    it('reports the retention refusal, not the earlier-row refusal, when both apply', async () => {
      // Order: blocked check, then the retention window, then the earlier-row
      // lookup. A row past the window is refused for age without any lookup.
      const { prisma, findFirst } = makePrisma([aged('evt-B', 200)]);
      findFirst.mockImplementation(async ({ where }: any) => (where.seq?.lt !== undefined ? { id: 'evt-A' } : null));

      const result = await replayDeadLettered(prisma, { id: 'evt-B' }, opts({ retentionHours: 168, now: NOW }));

      expect(result.refused).toHaveLength(1);
      expect(result.refused[0].reason).toMatch(/older than the retention window of 168 h/);
      expect(result.refused[0].reason).not.toMatch(/earlier dead-lettered/);
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('selects createdAt so the age can be checked', async () => {
      const { prisma, findMany } = makePrisma([aged('evt-1', 1)]);

      await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ force: false, retentionHours: 168, now: NOW }));

      expect(findMany.mock.calls[0][0].select).toEqual(expect.objectContaining({ createdAt: true }));
    });

    it('exits 1 through runReplay for an old row', async () => {
      const { prisma } = makePrisma([aged('evt-1', 169)]);
      const io = { log: jest.fn(), error: jest.fn() };

      const code = await runReplay(prisma, { id: 'evt-1', force: false }, io, { ...SETTINGS, retentionHours: 168, now: NOW });

      expect(code).toBe(1);
      expect(io.error).toHaveBeenCalledWith(expect.stringContaining('retention window'));
    });
  });

  describe('transaction timeout', () => {
    // The relay holds a later row's lock for up to publishTimeoutMs plus its own
    // margin, and the lock read waits for it. A fixed timeout shorter than that
    // aborts the replay while it is waiting.
    it('derives the timeout from the publish timeout, not a fixed value', async () => {
      const { prisma, transaction } = makePrisma([dead('evt-1', 'task-1', 5)]);

      await replayDeadLettered(prisma, { id: 'evt-1' }, opts({ publishTimeoutMs: 120_000 }));

      const timeout = (transaction.mock.calls[0][1] as { timeout: number }).timeout;
      expect(timeout).toBe(replayTransactionTimeoutMs({ publishTimeoutMs: 120_000 }));
      expect(timeout).toBeGreaterThan(125_000);
    });

    it('outlasts the relay lock hold (publish timeout plus its margin)', () => {
      expect(replayTransactionTimeoutMs({ publishTimeoutMs: 5000 })).toBeGreaterThan(5000 + 5000);
    });
  });

  describe('a failing row', () => {
    const rows = [dead('evt-1', 'task-1', 1), dead('evt-2', 'task-2', 2), dead('evt-3', 'task-3', 3)];
    const failTask2 = (queryRaw: jest.Mock) =>
      queryRaw.mockImplementation(async (_strings: unknown, aggregateId: unknown) => {
        if (aggregateId === 'task-2') throw new Error('Transaction already closed: timeout exceeded');
        return [];
      });

    it('does not stop the run: the other rows are still replayed and the failure is reported', async () => {
      const { prisma, queryRaw } = makePrisma(rows);
      failTask2(queryRaw);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.replayed).toBe(2);
      expect(result.replayedIds).toEqual(['evt-1', 'evt-3']);
      expect(result.failed).toEqual([
        expect.objectContaining({ id: 'evt-2', aggregateId: 'task-2', error: expect.stringContaining('timeout exceeded') }),
      ]);
      expect(result.refused).toEqual([]);
    });

    it('still runs the trailing update for BULLMQ rows', async () => {
      const { prisma, queryRaw, updateMany } = makePrisma([...rows, dead('job-1', 'task-4', 4, 'BULLMQ')]);
      failTask2(queryRaw);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(result.replayedIds).toEqual(['evt-1', 'evt-3', 'job-1']);
      expect(result.failed.map((f) => f.id)).toEqual(['evt-2']);
    });

    it('reports every id of the trailing update as failed when that update throws, and keeps the guarded results', async () => {
      const { prisma, updateMany } = makePrisma([dead('evt-1', 'task-1', 1), dead('job-1', 'task-4', 4, 'BULLMQ')]);
      updateMany.mockRejectedValueOnce(new Error('connection lost'));

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.replayedIds).toEqual(['evt-1']);
      expect(result.failed).toEqual([expect.objectContaining({ id: 'job-1', error: 'connection lost' })]);
    });

    it('skips later KAFKA rows of the SAME task after a failure, so seq order is kept', async () => {
      // A (seq 1) fails. If B (seq 2, same task) were replayed and sent, A would
      // later be refused without --force. A different task is not affected.
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2), dead('evt-C', 'task-2', 3)];
      const { prisma, queryRaw, executeRaw } = makePrisma(same);
      queryRaw.mockImplementation(async (_strings: unknown, aggregateId: unknown) => {
        if (aggregateId === 'task-1') throw new Error('connection reset');
        return [];
      });

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.failed.map((f) => f.id)).toEqual(['evt-A']);
      expect(result.skipped).toEqual([
        expect.objectContaining({ id: 'evt-B', aggregateId: 'task-1', reason: expect.stringContaining('evt-A') }),
      ]);
      // The reason matches the cause: a FAILED blocker says so and tells the
      // operator to fix it, not to use --force.
      expect(result.skipped[0].reason).toMatch(/\(row evt-A\) failed in this run/);
      expect(result.skipped[0].reason).toContain('Fix the cause and re-run.');
      expect(result.skipped[0].reason).not.toMatch(/refused|--force/);
      expect(result.replayedIds).toEqual(['evt-C']);
      expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-C']);
      expect(queryRaw.mock.calls.filter((c) => c[1] === 'task-1')).toHaveLength(1);
    });

    it('does not block a BULLMQ row of the same task: it skips the guard and goes in the batch', async () => {
      const mixed = [dead('evt-A', 'task-1', 1), dead('job-B', 'task-1', 2, 'BULLMQ')];
      const { prisma, queryRaw, updateMany } = makePrisma(mixed);
      queryRaw.mockRejectedValue(new Error('connection reset'));

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.skipped).toEqual([]);
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(result.replayedIds).toEqual(['job-B']);
    });

    it('skips a later row of the same task after a row refused by the ordering guard', async () => {
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2), dead('evt-C', 'task-2', 3)];
      const { prisma, executeRaw } = makePrisma(same, ['evt-A']);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.refused.map((r) => r.id)).toEqual(['evt-A']);
      expect(result.skipped.map((r) => r.id)).toEqual(['evt-B']);
      expect(result.skipped[0].reason).toMatch(/evt-A.*refused/);
      expect(result.replayedIds).toEqual(['evt-C']);
      expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-A', 'evt-C']);
    });

    it('does not block later rows when the refusal is only that the row is no longer dead-lettered', async () => {
      // A was already re-queued by someone else: the UPDATE changes nothing and
      // no later sent row exists. That is not an ordering problem, so B (same
      // task) is replayed rather than skipped with an out-of-order reason.
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)];
      const { prisma, executeRaw } = makePrisma(same, [], ['evt-B']);
      executeRaw.mockResolvedValueOnce(0);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.refused.map((r) => r.id)).toEqual(['evt-A']);
      expect(result.refused[0].reason).toMatch(/no longer dead-lettered/i);
      expect(result.skipped).toEqual([]);
      expect(result.replayedIds).toEqual(['evt-B']);
    });

    it('does not call a row out of order when it is no longer dead-lettered, even if a later row was sent', async () => {
      // A was re-queued by someone else and the relay already sent a later row L
      // (so the UPDATE matched nothing). Saying A "would be delivered out of
      // order" is wrong: nothing is replayed. The refusal is the non-blocking
      // one, so B (same task) is not held back by it.
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)];
      const { prisma, executeRaw } = makePrisma(same, ['evt-A'], ['evt-B']);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-A', 'evt-B']);
      expect(result.refused.map((r) => r.id)).toEqual(['evt-A']);
      expect(result.refused[0].reason).toMatch(/no longer dead-lettered/i);
      expect(result.refused[0].reason).not.toMatch(/out of order|already sent/i);
      expect(result.skipped).toEqual([]);
    });

    it('asks for the row still dead-lettered with failedAt not null, so a live row is not mistaken for a dead one', async () => {
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)];
      const { prisma, executeRaw, findFirst } = makePrisma(same, [], ['evt-B']);
      executeRaw.mockResolvedValueOnce(0);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      const reReads = findFirst.mock.calls.filter((c) => typeof c[0].where.id === 'string');
      expect(reReads.length).toBeGreaterThan(0);
      for (const call of reReads) {
        expect(call[0].where).toEqual({ id: 'evt-A', failedAt: { not: null } });
      }
      // The stub answers a re-read without that filter as if the row existed,
      // so a dropped filter would turn this into a still-dead refusal.
      expect(result.refused[0].reason).toMatch(/no longer dead-lettered/i);
      expect(result.skipped).toEqual([]);
    });

    it('blocks later rows when the row is still dead-lettered and its blocker cannot be found (purged or deleted)', async () => {
      // The UPDATE matched nothing because a later row L was sent, then L was
      // purged before the reason lookup. A is still dead-lettered, so B (same
      // task) must not be replayed ahead of it.
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)];
      const { prisma, executeRaw } = makePrisma(same, [], ['evt-A']);
      executeRaw.mockResolvedValueOnce(0);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.refused.map((r) => r.id)).toEqual(['evt-A']);
      expect(result.refused[0].reason).toMatch(/still dead-lettered/i);
      expect(result.refused[0].reason).toMatch(/purged or deleted meanwhile/i);
      expect(result.refused[0].reason).not.toMatch(/retention/i);
      expect(result.refused[0].reason).toMatch(/check the row/i);
      expect(result.refused[0].reason).toMatch(/--force/);
      expect(result.refused[0].reason).not.toMatch(/no longer dead-lettered/i);
      expect(result.skipped.map((r) => r.id)).toEqual(['evt-B']);
      expect(result.skipped[0].reason).toMatch(/evt-A.*refused/);
      expect(result.replayedIds).toEqual([]);
      expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-A']);
    });

    it('exits 1 for a still-dead row whose blocker is gone', async () => {
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)];
      const { prisma, executeRaw } = makePrisma(same, [], ['evt-A']);
      executeRaw.mockResolvedValueOnce(0);
      const io = { log: jest.fn(), error: jest.fn() };

      const code = await runReplay(prisma, { all: true, force: false }, io, SETTINGS);

      expect(code).toBe(1);
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Refused evt-A: .*still dead-lettered/));
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Skipped evt-B/));
    });

    it('makes runReplay report the skipped rows and exit 1', async () => {
      const same = [dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)];
      const { prisma, queryRaw } = makePrisma(same);
      queryRaw.mockRejectedValue(new Error('connection reset'));
      const io = { log: jest.fn(), error: jest.fn() };

      const code = await runReplay(prisma, { all: true, force: false }, io, SETTINGS);

      expect(code).toBe(1);
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Skipped evt-B: .*evt-A/));
    });

    it('words the failure as "may be unchanged", because a commit-time loss leaves the state unknown', async () => {
      const { prisma, queryRaw } = makePrisma([dead('evt-A', 'task-1', 1)]);
      queryRaw.mockRejectedValue(new Error('connection reset'));
      const io = { log: jest.fn(), error: jest.fn() };

      await runReplay(prisma, { id: 'evt-A', force: false }, io, SETTINGS);

      const line = String(io.error.mock.calls[0][0]);
      expect(line).toContain('may be unchanged');
      expect(line).toContain('check its state before re-running');
      expect(line).not.toMatch(/is unchanged/);
    });

    it('makes runReplay print the failure and the replayed rows, and exit 1', async () => {
      const { prisma, queryRaw } = makePrisma(rows);
      failTask2(queryRaw);
      const io = { log: jest.fn(), error: jest.fn() };

      const code = await runReplay(prisma, { all: true, force: false }, io, SETTINGS);

      expect(code).toBe(1);
      expect(io.log).toHaveBeenCalledWith('Re-queued 2 dead-lettered outbox row(s): evt-1, evt-3');
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Failed evt-2: .*timeout exceeded/));
    });
  });

  describe('the unconditional batch (BULLMQ and --force)', () => {
    const batch = [dead('job-1', 'task-1', 1, 'BULLMQ'), dead('job-2', 'task-2', 2, 'BULLMQ')];

    it('reports a shortfall when the update changed fewer rows than it was given, with the ids tried', async () => {
      const { prisma, updateMany } = makePrisma(batch);
      updateMany.mockResolvedValueOnce({ count: 1 });

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.replayed).toBe(1);
      expect(result.batchShortfall).toEqual({ attempted: ['job-1', 'job-2'], requeued: 1 });
    });

    it('has no shortfall when every row matched', async () => {
      const { prisma } = makePrisma(batch);

      const result = await replayDeadLettered(prisma, { all: true }, opts());

      expect(result.batchShortfall).toBeUndefined();
      expect(result.replayedIds).toEqual(['job-1', 'job-2']);
    });

    it('makes runReplay warn with the count and the ids, and exit 1', async () => {
      const { prisma, updateMany } = makePrisma(batch);
      updateMany.mockResolvedValueOnce({ count: 1 });
      const io = { log: jest.fn(), error: jest.fn() };

      const code = await runReplay(prisma, { all: true, force: false }, io, SETTINGS);

      expect(code).toBe(1);
      expect(io.log).toHaveBeenCalledWith('Re-queued 1 dead-lettered outbox row(s)');
      const line = String(io.error.mock.calls[0][0]);
      expect(line).toMatch(/Warning: 1 of 2/);
      expect(line).toContain('job-1, job-2');
      // The ids are the ones tried, not the ones re-queued: updateMany reports a count only.
      expect(line).toMatch(/tried/i);
      expect(line).toMatch(/outcome per row is unknown/i);
      expect(line).toMatch(/concurrent/i);
    });
  });

  describe('an earlier dead-lettered row outside the run', () => {
    // 'outbox-replay evt-B' with an earlier row A of the same task still dead:
    // B would be sent, and A could then only be replayed out of order.
    const rows = [dead('evt-B', 'task-1', 2)];
    const withEarlier = (findFirst: jest.Mock) =>
      findFirst.mockImplementation(async ({ where }: any) => (where.seq?.lt !== undefined ? { id: 'evt-A' } : null));

    it('refuses a single-id replay of a KAFKA row, naming the earlier row and what to do', async () => {
      const { prisma, findFirst, transaction } = makePrisma(rows);
      withEarlier(findFirst);

      const result = await replayDeadLettered(prisma, { id: 'evt-B' }, opts());

      expect(result.replayedIds).toEqual([]);
      expect(result.refused).toHaveLength(1);
      expect(result.refused[0].id).toBe('evt-B');
      expect(result.refused[0].reason).toContain('evt-A');
      expect(result.refused[0].reason).toMatch(/replay evt-A first/i);
      expect(result.refused[0].reason).toMatch(/--all/);
      expect(result.refused[0].reason).toMatch(/--force/);
      expect(transaction).not.toHaveBeenCalled();
    });

    it('looks for an earlier dead KAFKA row of the same task (the row itself is excluded by seq)', async () => {
      const { prisma, findFirst } = makePrisma(rows);

      await replayDeadLettered(prisma, { id: 'evt-B' }, opts());

      const where = findFirst.mock.calls[0][0].where;
      expect(where).toEqual({
        aggregateId: 'task-1',
        channel: 'KAFKA',
        failedAt: { not: null },
        seq: { lt: 2n },
      });
    });

    it('replays the row when no earlier dead-lettered row exists', async () => {
      const { prisma } = makePrisma(rows);

      const result = await replayDeadLettered(prisma, { id: 'evt-B' }, opts());

      expect(result.replayedIds).toEqual(['evt-B']);
      expect(result.refused).toEqual([]);
    });

    it('records a failure of the lookup itself as a failed row, and replays nothing', async () => {
      // The lookup runs inside the per-row try, so a database error is a failed
      // row (exit 1), not a crash. In a single-id run there is no later row to
      // block, so the blocker itself is not observable here.
      const { prisma, findFirst, transaction } = makePrisma(rows);
      findFirst.mockRejectedValue(new Error('connection reset'));
      const io = { log: jest.fn(), error: jest.fn() };

      const result = await replayDeadLettered(prisma, { id: 'evt-B' }, opts());
      const code = await runReplay(prisma, { id: 'evt-B', force: false }, io, SETTINGS);

      expect(result.failed).toEqual([expect.objectContaining({ id: 'evt-B', error: 'connection reset' })]);
      expect(result.refused).toEqual([]);
      expect(result.replayedIds).toEqual([]);
      expect(transaction).not.toHaveBeenCalled();
      expect(code).toBe(1);
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Failed evt-B: connection reset/));
    });

    it('is not checked with --force', async () => {
      const { prisma, findFirst, updateMany } = makePrisma(rows);
      withEarlier(findFirst);

      const result = await replayDeadLettered(prisma, { id: 'evt-B' }, opts({ force: true }));

      expect(findFirst).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(result.replayedIds).toEqual(['evt-B']);
    });

    it('is not checked for a BULLMQ row', async () => {
      const { prisma, findFirst } = makePrisma([dead('job-B', 'task-1', 2, 'BULLMQ')]);
      withEarlier(findFirst);

      const result = await replayDeadLettered(prisma, { id: 'job-B' }, opts());

      expect(findFirst).not.toHaveBeenCalled();
      expect(result.replayedIds).toEqual(['job-B']);
    });

    it('is not queried with --all, where every dead row is already in the run', async () => {
      const { prisma, findFirst } = makePrisma([dead('evt-A', 'task-1', 1), dead('evt-B', 'task-1', 2)]);

      await replayDeadLettered(prisma, { all: true }, opts());

      expect(findFirst.mock.calls.filter((c) => c[0].where.seq?.lt !== undefined)).toEqual([]);
    });

    it('makes runReplay print the refusal and exit 1', async () => {
      const { prisma, findFirst } = makePrisma(rows);
      withEarlier(findFirst);
      const io = { log: jest.fn(), error: jest.fn() };

      const code = await runReplay(prisma, { id: 'evt-B', force: false }, io, SETTINGS);

      expect(code).toBe(1);
      expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Refused evt-B: .*evt-A/));
    });

    it('says in the help text that an earlier dead-lettered row of the task must be replayed first', () => {
      expect(REPLAY_HELP).toMatch(/earlier\s+dead-lettered/i);
      expect(REPLAY_HELP).toMatch(/replay\s+the\s+earlier\s+row\s+first/i);
    });
  });

  it('does nothing when no matching row is dead-lettered', async () => {
    const { prisma, updateMany, executeRaw } = makePrisma([]);

    const result = await replayDeadLettered(prisma, { id: 'missing' }, opts({ force: false }));

    expect(result).toEqual({ replayed: 0, replayedIds: [], refused: [], failed: [], skipped: [] });
    expect(updateMany).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });
});

describe('runReplay exit code', () => {
  const out = () => ({ log: jest.fn(), error: jest.fn() });

  it('exits 1 and prints the refusal when the conditional update changes nothing (count 0)', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'evt-1', aggregateId: 'task-1', channel: 'KAFKA', seq: 5n }]);
    const findFirst = jest.fn().mockResolvedValue({ id: 'evt-9' });
    const executeRaw = jest.fn().mockResolvedValue(0);
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: executeRaw };
    const prisma = {
      outboxEvent: { findMany, findFirst, updateMany: jest.fn() },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    } as any;
    const io = out();

    const code = await runReplay(prisma, { id: 'evt-1', force: false }, io, SETTINGS);

    expect(code).toBe(1);
    expect(io.log).toHaveBeenCalledWith('Re-queued 0 dead-lettered outbox row(s)');
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining('Refused evt-1'));
  });

  it('exits 0 when every row was re-queued', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'evt-1', aggregateId: 'task-1', channel: 'KAFKA', seq: 5n }]);
    const executeRaw = jest.fn().mockResolvedValue(1);
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: executeRaw };
    const prisma = {
      outboxEvent: { findMany, findFirst: jest.fn(), updateMany: jest.fn() },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    } as any;
    const io = out();

    const code = await runReplay(prisma, { id: 'evt-1', force: false }, io, SETTINGS);

    expect(code).toBe(0);
    expect(io.error).not.toHaveBeenCalled();
  });
});
