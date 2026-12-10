import { OutboxRelayService, OutboxRow, seqToNumber } from './outbox-relay.service';

describe('seqToNumber', () => {
  it('converts a bigint and a number inside the safe range to the same number', () => {
    expect(seqToNumber(41n, 'r')).toBe(41);
    expect(seqToNumber(41, 'r')).toBe(41);
    expect(seqToNumber(BigInt(Number.MAX_SAFE_INTEGER), 'r')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects the first bigint above the safe range, naming the row', () => {
    expect(() => seqToNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 'row-9')).toThrow(
      /row-9 seq 9007199254740992 is outside the safe integer range/,
    );
  });

  it.each([[1.5], [Number.NaN], [Number.POSITIVE_INFINITY]])('rejects the non-integer number %p with its own message', (bad) => {
    expect(() => seqToNumber(bad, 'row-9')).toThrow(/row-9 seq .* is not an integer/);
  });

  it('rejects an unsafe integer number as outside the safe range', () => {
    expect(() => seqToNumber(2 ** 53, 'row-9')).toThrow(/outside the safe integer range/);
  });
});

describe('OutboxRelayService', () => {
  let relay: OutboxRelayService;
  let tx: { $queryRaw: jest.Mock; outboxEvent: { update: jest.Mock } };
  let prisma: { $transaction: jest.Mock; $executeRaw: jest.Mock };
  let taskQueue: { publishTaskCreated: jest.Mock; publishTaskCompleted: jest.Mock };
  let kafka: { publish: jest.Mock };

  const row = (over: Partial<OutboxRow> = {}): OutboxRow => ({
    id: 'evt-1',
    channel: 'KAFKA',
    eventType: 'task.created',
    aggregateId: 'task-1',
    payload: { userId: 'u1', taskId: 'task-1', title: 'Write tests' },
    attempts: 0,
    ...over,
  });

  // Each claim returns at most one row, then nothing once the queue is empty.
  const feed = (...rows: OutboxRow[]) => {
    const pending = [...rows];
    tx.$queryRaw.mockImplementation(async () => (pending.length ? [pending.shift()] : []));
  };

  const claimSql = () => (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      outboxEvent: { update: jest.fn().mockResolvedValue({}) },
    };
    prisma = {
      $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    taskQueue = {
      publishTaskCreated: jest.fn().mockResolvedValue(undefined),
      publishTaskCompleted: jest.fn().mockResolvedValue(undefined),
    };
    kafka = { publish: jest.fn().mockResolvedValue(undefined) };
    relay = new OutboxRelayService(prisma as any, taskQueue as any, kafka as any);
  });

  it('claims one pending row with FOR UPDATE SKIP LOCKED', async () => {
    await relay.processBatch();

    const sql = claimSql();
    expect(sql).toContain('FOR UPDATE OF o SKIP LOCKED');
    expect(sql).toContain('LIMIT 1');
    expect(sql).toContain('o."sentAt" IS NULL');
    expect(sql).toContain('o."failedAt" IS NULL');
    expect(sql).toContain('ORDER BY o."seq"');
  });

  // These assert the query text only. SKIP LOCKED and the NOT EXISTS ordering
  // have not been run against a live Postgres.
  it('does not claim a row while an earlier row of the same task and channel is pending', async () => {
    await relay.processBatch();

    const normalised = claimSql().replace(/\s+/g, ' ');
    expect(normalised).toContain(
      'NOT EXISTS ( SELECT 1 FROM "outbox_events" o2 WHERE o2."aggregateId" = o."aggregateId" ' +
        'AND o2."channel" = o."channel" AND o2."sentAt" IS NULL AND o2."failedAt" IS NULL ' +
        'AND o2."seq" < o."seq" )',
    );
  });

  // createdAt is the column default, which Postgres evaluates at transaction
  // start, so a writer that waited on the task row lock can get an earlier
  // createdAt than the writer that committed first. seq is taken at insert time,
  // after that lock. These assertions cover the query text only; the lock and
  // ordering behaviour is not verified without a live Postgres.
  it('orders the claim and the same-task guard by seq, not by createdAt or id', async () => {
    await relay.processBatch();

    const sql = claimSql();
    expect(sql).not.toContain('"createdAt"');
    expect(sql).not.toMatch(/ORDER BY[^)]*o\."id"/);
  });

  it('claims only rows that are due', async () => {
    await relay.processBatch();

    expect(claimSql()).toContain(`(o."nextAttemptAt" IS NULL OR o."nextAttemptAt" <= (now() AT TIME ZONE 'UTC'))`);
  });

  it('publishes a Kafka row keyed by the aggregate and carrying the outbox id, then marks it sent', async () => {
    feed(row());

    const handled = await relay.processBatch();

    expect(handled).toBe(1);
    expect(kafka.publish).toHaveBeenCalledWith(
      'task.created',
      'task-1',
      { userId: 'u1', taskId: 'task-1', title: 'Write tests' },
      'evt-1',
    );
    expect(tx.outboxEvent.update).toHaveBeenCalledWith({
      where: { id: 'evt-1' },
      data: { sentAt: expect.any(Date), attempts: { increment: 1 }, lastError: null },
    });
  });

  describe('event sequence', () => {
    it('adds the row seq to the Kafka payload as a number, so consumers can version their writes', async () => {
      // Postgres hands a BIGSERIAL back as a bigint, which JSON cannot carry.
      feed(row({ seq: 41n }));

      await relay.processBatch();

      expect(kafka.publish).toHaveBeenCalledWith(
        'task.created',
        'task-1',
        { userId: 'u1', taskId: 'task-1', title: 'Write tests', seq: 41 },
        'evt-1',
      );
    });

    it('selects seq in the claim query', async () => {
      await relay.processBatch();

      expect(claimSql()).toContain('o."seq"');
      expect(claimSql().split('FROM')[0]).toContain('o."seq"');
    });

    it('fails the publish, instead of rounding, when seq is beyond the safe integer range', async () => {
      feed(row({ seq: BigInt(Number.MAX_SAFE_INTEGER) + 1n }));

      await relay.processBatch();

      expect(kafka.publish).not.toHaveBeenCalled();
      expect(tx.outboxEvent.update.mock.calls[0][0].data.lastError).toMatch(/seq/);
    });

    it('publishes a boolean payload field as a boolean, not coerced to a string', async () => {
      feed(
        row({
          eventType: 'task.updated',
          payload: { userId: 'u1', taskId: 'task-1', title: 'Write tests', status: 'COMPLETED', becameCompleted: true },
        }),
      );

      await relay.processBatch();

      expect(kafka.publish.mock.calls[0][2]).toMatchObject({ becameCompleted: true });
    });

    it('leaves the payload as it was when a row has no seq', async () => {
      feed(row());

      await relay.processBatch();

      expect(kafka.publish.mock.calls[0][2]).not.toHaveProperty('seq');
    });
  });

  it('uses the outbox id as the BullMQ job id so a replay is deduplicated', async () => {
    feed(
      row({ id: 'evt-2', channel: 'BULLMQ', eventType: 'task.created' }),
      row({ id: 'evt-3', channel: 'BULLMQ', eventType: 'task.completed' }),
    );

    await relay.processBatch();

    expect(taskQueue.publishTaskCreated).toHaveBeenCalledWith('u1', 'task-1', 'Write tests', 'evt-2');
    expect(taskQueue.publishTaskCompleted).toHaveBeenCalledWith('u1', 'task-1', 'Write tests', 'evt-3');
    expect(kafka.publish).not.toHaveBeenCalled();
  });

  describe.each(['task.created', 'task.completed'])('a %s BullMQ row whose userId is not a string', (eventType) => {
    it.each([
      ['missing', undefined],
      ['a number', 5],
      ['null', null],
    ])('fails when userId is %s, instead of queueing the job', async (_label, userId) => {
      const payload = { taskId: 'task-1', title: 'Write tests' } as Record<string, unknown>;
      if (userId !== undefined) payload.userId = userId;
      feed(row({ id: 'evt-4', channel: 'BULLMQ', eventType, payload: payload as OutboxRow['payload'] }));

      await relay.processBatch();

      expect(taskQueue.publishTaskCreated).not.toHaveBeenCalled();
      expect(taskQueue.publishTaskCompleted).not.toHaveBeenCalled();
      expect(tx.outboxEvent.update.mock.calls[0][0].data.lastError).toMatch(/no string userId/);
    });
  });

  it('dead-letters a BullMQ row with a malformed payload on its last attempt', async () => {
    feed(
      row({
        id: 'evt-5',
        channel: 'BULLMQ',
        eventType: 'task.completed',
        attempts: 23,
        payload: { taskId: 'task-1', title: 'Write tests' },
      }),
    );

    await relay.processBatch();

    expect(taskQueue.publishTaskCompleted).not.toHaveBeenCalled();
    expect(tx.outboxEvent.update).toHaveBeenCalledWith({
      where: { id: 'evt-5' },
      data: {
        attempts: { increment: 1 },
        lastError: expect.stringMatching(/no string userId/),
        failedAt: expect.any(Date),
      },
    });
  });

  describe('transactions', () => {
    it('opens one short transaction per row instead of one for the whole batch', async () => {
      feed(row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' }));

      const handled = await relay.processBatch();

      expect(handled).toBe(3);
      // three rows, plus the claim that found the queue empty
      expect(prisma.$transaction).toHaveBeenCalledTimes(4);
    });

    it('sets a transaction timeout above the publish timeout', async () => {
      await relay.processBatch();

      const options = prisma.$transaction.mock.calls[0][1];
      expect(options.timeout).toBe(10000); // 5000 ms publish timeout + 5000 ms margin
      expect(options.timeout).toBeGreaterThan(relay.config.publishTimeoutMs);
    });

    it('stops after batchSize rows', async () => {
      relay.config.batchSize = 2;
      feed(row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' }));

      expect(await relay.processBatch()).toBe(2);
      expect(kafka.publish).toHaveBeenCalledTimes(2);
    });
  });

  describe('publish timeout', () => {
    it('records a publish that never settles as a failure instead of hanging', async () => {
      relay.config.publishTimeoutMs = 20;
      feed(row());
      kafka.publish.mockReturnValue(new Promise(() => undefined));

      const handled = await relay.processBatch();

      expect(handled).toBe(1);
      const data = tx.outboxEvent.update.mock.calls[0][0].data;
      expect(data.lastError).toBe('publish timed out after 20 ms');
      expect(data.nextAttemptAt).toBeInstanceOf(Date);
      expect(data).not.toHaveProperty('sentAt');
    });

    it('does not leave an unhandled rejection when the timed-out publish fails later', async () => {
      relay.config.publishTimeoutMs = 10;
      feed(row());
      let fail!: (err: Error) => void;
      kafka.publish.mockReturnValue(new Promise((_, reject) => (fail = reject)));
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);

      await relay.processBatch();
      fail(new Error('late failure'));
      await new Promise((resolve) => setImmediate(resolve));

      process.off('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
    });
  });

  describe('when a publish fails', () => {
    it('leaves the row pending, records the error and the attempt', async () => {
      feed(row());
      kafka.publish.mockRejectedValue(new Error('broker unavailable'));

      const handled = await relay.processBatch();

      expect(handled).toBe(1);
      expect(tx.outboxEvent.update).toHaveBeenCalledTimes(1);
      expect(tx.outboxEvent.update).toHaveBeenCalledWith({
        where: { id: 'evt-1' },
        data: {
          attempts: { increment: 1 },
          lastError: 'broker unavailable',
          nextAttemptAt: expect.any(Date),
        },
      });
      const data = tx.outboxEvent.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('sentAt');
    });

    it('retries the same row on the next poll and marks it sent once the broker is back', async () => {
      kafka.publish
        .mockRejectedValueOnce(new Error('broker unavailable'))
        .mockResolvedValueOnce(undefined);

      feed(row());
      await relay.processBatch();
      feed(row());
      const second = await relay.processBatch();

      expect(second).toBe(1);
      expect(kafka.publish).toHaveBeenCalledTimes(2);
      expect(tx.outboxEvent.update).toHaveBeenLastCalledWith({
        where: { id: 'evt-1' },
        data: expect.objectContaining({ sentAt: expect.any(Date) }),
      });
    });

    it('carries on after a failure: the same task stays behind the failed row, other tasks go ahead', async () => {
      // A small in-memory model of the claim query (pending rows, backoff, and
      // the NOT EXISTS guard on aggregateId and channel), so the relay is
      // exercised against rows that really share a task. The guard itself is
      // SQL; its text is pinned in the tests above and its behaviour needs a
      // live Postgres, so this checks what the relay does around it: it records
      // the failure with a future nextAttemptAt and keeps claiming.
      type Model = OutboxRow & { seq: number; sentAt?: Date; failedAt?: Date; nextAttemptAt?: Date };
      const rows: Model[] = [
        { ...row({ id: 'evt-1', aggregateId: 'task-1' }), seq: 1 },
        { ...row({ id: 'evt-2', aggregateId: 'task-1', eventType: 'task.updated' }), seq: 2 },
        { ...row({ id: 'evt-3', aggregateId: 'task-2', eventType: 'task.updated' }), seq: 3 },
      ];
      const pending = () => rows.filter((r) => !r.sentAt && !r.failedAt);
      tx.$queryRaw.mockImplementation(async () => {
        const claim = pending().find(
          (r) =>
            (!r.nextAttemptAt || r.nextAttemptAt.getTime() <= Date.now()) &&
            !pending().some(
              (o) => o.aggregateId === r.aggregateId && o.channel === r.channel && o.seq < r.seq,
            ),
        );
        return claim ? [claim] : [];
      });
      tx.outboxEvent.update.mockImplementation(async ({ where, data }: any) => {
        const target = rows.find((r) => r.id === where.id)!;
        if (data.sentAt) target.sentAt = data.sentAt;
        if (data.failedAt) target.failedAt = data.failedAt;
        if (data.nextAttemptAt) target.nextAttemptAt = data.nextAttemptAt;
        return {};
      });
      // evt-1 is the first publish and it fails; everything else succeeds.
      kafka.publish.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);

      const handled = await relay.processBatch();

      expect(handled).toBe(2);
      // evt-2 shares task-1 with the failed evt-1, so it is never published.
      expect(kafka.publish.mock.calls.map((call) => call[3])).toEqual(['evt-1', 'evt-3']);
      expect(rows.map((r) => [r.id, r.sentAt ? 'sent' : 'pending'])).toEqual([
        ['evt-1', 'pending'],
        ['evt-2', 'pending'],
        ['evt-3', 'sent'],
      ]);
      expect(rows[0].nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    });

    describe('retry schedule', () => {
      const NOW = 1_800_000_000_000;
      let nowSpy: jest.SpyInstance;

      beforeEach(() => {
        nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
      });
      afterEach(() => nowSpy.mockRestore());

      it.each([
        [0, 1000],
        [1, 2000],
        [8, 256000],
        [9, 300000],
        [15, 300000],
      ])('after failure with %i prior attempts, schedules the next attempt %i ms later', async (attempts, delay) => {
        feed(row({ attempts }));
        kafka.publish.mockRejectedValue(new Error('broker unavailable'));

        await relay.processBatch();

        const data = tx.outboxEvent.update.mock.calls[0][0].data;
        expect(data.nextAttemptAt).toEqual(new Date(NOW + delay));
        expect(data).not.toHaveProperty('failedAt');
      });

      it('does not dead-letter a row through a burst of 10 consecutive failures', async () => {
        kafka.publish.mockRejectedValue(new Error('broker down'));

        for (let attempts = 0; attempts < 10; attempts++) {
          feed(row({ attempts }));
          await relay.processBatch();
        }

        expect(tx.outboxEvent.update).toHaveBeenCalledTimes(10);
        for (const [call] of tx.outboxEvent.update.mock.calls) {
          expect(call.data).not.toHaveProperty('failedAt');
          expect(call.data.nextAttemptAt).toBeInstanceOf(Date);
        }
      });
    });

    describe('dead letter after max attempts', () => {
      it('marks the row failed on its last attempt, without scheduling another', async () => {
        feed(row({ attempts: 23 }));
        kafka.publish.mockRejectedValue(new Error('poison'));

        const handled = await relay.processBatch();

        expect(handled).toBe(1);
        expect(tx.outboxEvent.update).toHaveBeenCalledWith({
          where: { id: 'evt-1' },
          data: {
            attempts: { increment: 1 },
            lastError: 'poison',
            failedAt: expect.any(Date),
          },
        });
      });

      it('does not mark the row failed before its last attempt', async () => {
        feed(row({ attempts: 22 }));
        kafka.publish.mockRejectedValue(new Error('poison'));

        await relay.processBatch();

        expect(tx.outboxEvent.update.mock.calls[0][0].data).not.toHaveProperty('failedAt');
      });

      it('keeps publishing the rows behind a dead-lettered row', async () => {
        feed(
          row({ id: 'evt-poison', attempts: 23 }),
          row({ id: 'evt-2', eventType: 'task.updated' }),
          row({ id: 'evt-3', eventType: 'task.deleted' }),
        );
        kafka.publish
          .mockRejectedValueOnce(new Error('poison'))
          .mockResolvedValue(undefined);

        const handled = await relay.processBatch();

        expect(handled).toBe(3);
        expect(kafka.publish).toHaveBeenCalledTimes(3);
        const updates = tx.outboxEvent.update.mock.calls.map((c) => [
          c[0].where.id,
          'failedAt' in c[0].data ? 'failed' : 'sent',
        ]);
        expect(updates).toEqual([
          ['evt-poison', 'failed'],
          ['evt-2', 'sent'],
          ['evt-3', 'sent'],
        ]);
      });
    });

    it('truncates a very long error message before storing it', async () => {
      feed(row());
      kafka.publish.mockRejectedValue(new Error('x'.repeat(2000)));

      await relay.processBatch();

      expect(tx.outboxEvent.update.mock.calls[0][0].data.lastError).toHaveLength(500);
    });

    it('treats an unknown BullMQ event type as a failure instead of dropping it', async () => {
      feed(row({ channel: 'BULLMQ', eventType: 'task.mystery' }));

      await relay.processBatch();

      expect(tx.outboxEvent.update.mock.calls[0][0].data.lastError).toContain('task.mystery');
    });
  });

  describe('tick', () => {
    it('does not start a second poll while one is running', async () => {
      let release!: () => void;
      tx.$queryRaw.mockReturnValue(new Promise<OutboxRow[]>((resolve) => (release = () => resolve([]))));

      const first = relay.tick();
      await relay.tick(); // returns immediately: a poll is already running
      release();
      await first;

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('swallows a database error so the timer keeps running', async () => {
      prisma.$transaction.mockRejectedValue(new Error('db down'));

      await expect(relay.tick()).resolves.toBeUndefined();
      // and it can poll again afterwards
      prisma.$transaction.mockImplementation((cb: (c: typeof tx) => unknown) => cb(tx));
      tx.$queryRaw.mockResolvedValue([]);
      await relay.tick();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });
});
