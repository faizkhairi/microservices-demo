import { REPLAY_HELP, parseReplayArgs, replayDeadLettered, runReplay } from './outbox-replay';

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

  it('says in the help text that BULLMQ rows skip the ordering check', () => {
    expect(REPLAY_HELP).toMatch(/BULLMQ rows skip the check/);
    expect(REPLAY_HELP).toMatch(/job id/i);
  });

  it('says that the check and the re-queue are one statement', () => {
    expect(REPLAY_HELP).toMatch(/one SQL statement/i);
    expect(REPLAY_HELP).toMatch(/raced/i);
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
  const makePrisma = (dead: Dead[], sentLater: string[] = []) => {
    const findMany = jest.fn().mockResolvedValue(dead);
    const findFirst = jest.fn(async ({ where }: any) => {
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
    return {
      prisma: { outboxEvent: { findMany, findFirst, updateMany }, $executeRaw: executeRaw } as any,
      findMany,
      findFirst,
      updateMany,
      executeRaw,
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

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: false });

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

  it('refuses a row whose later sibling was already sent, and says why', async () => {
    const { prisma } = makePrisma([dead('evt-1', 'task-1', 5)], ['evt-1']);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: false });

    expect(result.replayed).toBe(0);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0]).toMatchObject({ id: 'evt-1', aggregateId: 'task-1' });
    expect(result.refused[0].reason).toMatch(/later/i);
    expect(result.refused[0].reason).toContain('later-of-evt-1');
    expect(result.refused[0].reason).toMatch(/--force/);
  });

  it('reports a row as refused when the conditional update changes nothing and no later row is visible (raced)', async () => {
    // findMany saw the row dead-lettered; by the time of the UPDATE a later
    // row was sent (or someone else re-queued it), so the statement matched
    // nothing. Reading the later row again finds none here.
    const { prisma, executeRaw, findFirst } = makePrisma([dead('evt-1', 'task-1', 5)]);
    executeRaw.mockResolvedValueOnce(0);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: false });

    expect(result.replayed).toBe(0);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0].id).toBe('evt-1');
    expect(result.refused[0].reason).toMatch(/raced/i);
    expect(result.refused[0].reason).toMatch(/nothing was changed/i);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('with --all, replays the safe rows and refuses only the unsafe ones', async () => {
    const { prisma, executeRaw } = makePrisma(
      [dead('evt-1', 'task-1', 5), dead('evt-2', 'task-2', 6)],
      ['evt-1'],
    );

    const result = await replayDeadLettered(prisma, { all: true }, { force: false });

    expect(result.replayed).toBe(1);
    expect(result.refused.map((r) => r.id)).toEqual(['evt-1']);
    expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-1', 'evt-2']);
  });

  it('replays a row anyway with --force, with the unconditional update and no check', async () => {
    const { prisma, updateMany, findFirst, executeRaw } = makePrisma([dead('evt-1', 'task-1', 5)], ['evt-1']);

    const result = await replayDeadLettered(prisma, { id: 'evt-1' }, { force: true });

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

    const result = await replayDeadLettered(prisma, { id: 'job-1' }, { force: false });

    expect(result).toEqual({ replayed: 1, refused: [] });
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

    const result = await replayDeadLettered(prisma, { all: true }, { force: false });

    expect(result.replayed).toBe(2);
    expect(result.refused.map((r) => r.id)).toEqual(['evt-1']);
    expect(executeRaw.mock.calls.map((c) => c[1])).toEqual(['evt-1', 'evt-2']);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['job-1'] }, failedAt: { not: null } } }));
  });

  it('does nothing when no matching row is dead-lettered', async () => {
    const { prisma, updateMany, executeRaw } = makePrisma([]);

    const result = await replayDeadLettered(prisma, { id: 'missing' }, { force: false });

    expect(result).toEqual({ replayed: 0, refused: [] });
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
    const prisma = { outboxEvent: { findMany, findFirst, updateMany: jest.fn() }, $executeRaw: executeRaw } as any;
    const io = out();

    const code = await runReplay(prisma, { id: 'evt-1', force: false }, io);

    expect(code).toBe(1);
    expect(io.log).toHaveBeenCalledWith('Re-queued 0 dead-lettered outbox row(s)');
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining('Refused evt-1'));
  });

  it('exits 0 when every row was re-queued', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'evt-1', aggregateId: 'task-1', channel: 'KAFKA', seq: 5n }]);
    const executeRaw = jest.fn().mockResolvedValue(1);
    const prisma = { outboxEvent: { findMany, findFirst: jest.fn(), updateMany: jest.fn() }, $executeRaw: executeRaw } as any;
    const io = out();

    const code = await runReplay(prisma, { id: 'evt-1', force: false }, io);

    expect(code).toBe(0);
    expect(io.error).not.toHaveBeenCalled();
  });
});
