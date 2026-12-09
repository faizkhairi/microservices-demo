import { OutboxRelayService, OutboxRow } from './outbox-relay.service';

describe('OutboxRelayService', () => {
  let relay: OutboxRelayService;
  let tx: { $queryRaw: jest.Mock; outboxEvent: { update: jest.Mock } };
  let prisma: { $transaction: jest.Mock };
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

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn(),
      outboxEvent: { update: jest.fn().mockResolvedValue({}) },
    };
    prisma = { $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)) };
    taskQueue = {
      publishTaskCreated: jest.fn().mockResolvedValue(undefined),
      publishTaskCompleted: jest.fn().mockResolvedValue(undefined),
    };
    kafka = { publish: jest.fn().mockResolvedValue(undefined) };
    relay = new OutboxRelayService(prisma as any, taskQueue as any, kafka as any);
  });

  it('claims pending rows with FOR UPDATE SKIP LOCKED', async () => {
    tx.$queryRaw.mockResolvedValue([]);

    await relay.processBatch();

    const sql = (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain('"sentAt" IS NULL');
    expect(sql).toContain('"failedAt" IS NULL');
    expect(sql).toContain('ORDER BY "createdAt"');
  });

  it('publishes a Kafka row keyed by the aggregate and carrying the outbox id, then marks it sent', async () => {
    tx.$queryRaw.mockResolvedValue([row()]);

    const published = await relay.processBatch();

    expect(published).toBe(1);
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

  it('uses the outbox id as the BullMQ job id so a replay is deduplicated', async () => {
    tx.$queryRaw.mockResolvedValue([
      row({ id: 'evt-2', channel: 'BULLMQ', eventType: 'task.created' }),
      row({ id: 'evt-3', channel: 'BULLMQ', eventType: 'task.completed' }),
    ]);

    await relay.processBatch();

    expect(taskQueue.publishTaskCreated).toHaveBeenCalledWith('u1', 'task-1', 'Write tests', 'evt-2');
    expect(taskQueue.publishTaskCompleted).toHaveBeenCalledWith('u1', 'task-1', 'Write tests', 'evt-3');
    expect(kafka.publish).not.toHaveBeenCalled();
  });

  describe('when a publish fails', () => {
    it('leaves the row pending, records the error and the attempt', async () => {
      tx.$queryRaw.mockResolvedValue([row()]);
      kafka.publish.mockRejectedValue(new Error('broker unavailable'));

      const published = await relay.processBatch();

      expect(published).toBe(0);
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
      tx.$queryRaw.mockResolvedValue([row()]);
      kafka.publish
        .mockRejectedValueOnce(new Error('broker unavailable'))
        .mockResolvedValueOnce(undefined);

      await relay.processBatch();
      const second = await relay.processBatch();

      expect(second).toBe(1);
      expect(kafka.publish).toHaveBeenCalledTimes(2);
      expect(tx.outboxEvent.update).toHaveBeenLastCalledWith({
        where: { id: 'evt-1' },
        data: expect.objectContaining({ sentAt: expect.any(Date) }),
      });
    });

    it('stops the batch so later events are not sent ahead of the failed one', async () => {
      tx.$queryRaw.mockResolvedValue([
        row({ id: 'evt-1' }),
        row({ id: 'evt-2', eventType: 'task.updated' }),
        row({ id: 'evt-3', eventType: 'task.deleted' }),
      ]);
      kafka.publish.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));

      const published = await relay.processBatch();

      expect(published).toBe(1);
      expect(kafka.publish).toHaveBeenCalledTimes(2); // evt-3 never attempted
      const updatedIds = tx.outboxEvent.update.mock.calls.map((c) => c[0].where.id);
      expect(updatedIds).toEqual(['evt-1', 'evt-2']);
    });

    describe('dead letter after max attempts', () => {
      it('marks the row failed on its last attempt', async () => {
        tx.$queryRaw.mockResolvedValue([row({ attempts: 23 })]);
        kafka.publish.mockRejectedValue(new Error('poison'));

        const published = await relay.processBatch();

        expect(published).toBe(0);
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
        tx.$queryRaw.mockResolvedValue([row({ attempts: 22 })]);
        kafka.publish.mockRejectedValue(new Error('poison'));

        await relay.processBatch();

        expect(tx.outboxEvent.update.mock.calls[0][0].data).not.toHaveProperty('failedAt');
      });

      it('keeps publishing the rows behind a dead-lettered row', async () => {
        tx.$queryRaw.mockResolvedValue([
          row({ id: 'evt-poison', attempts: 23 }),
          row({ id: 'evt-2', eventType: 'task.updated' }),
          row({ id: 'evt-3', eventType: 'task.deleted' }),
        ]);
        kafka.publish
          .mockRejectedValueOnce(new Error('poison'))
          .mockResolvedValue(undefined);

        const published = await relay.processBatch();

        expect(published).toBe(2);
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
      tx.$queryRaw.mockResolvedValue([row()]);
      kafka.publish.mockRejectedValue(new Error('x'.repeat(2000)));

      await relay.processBatch();

      expect(tx.outboxEvent.update.mock.calls[0][0].data.lastError).toHaveLength(500);
    });

    it('treats an unknown BullMQ event type as a failure instead of dropping it', async () => {
      tx.$queryRaw.mockResolvedValue([row({ channel: 'BULLMQ', eventType: 'task.mystery' })]);

      const published = await relay.processBatch();

      expect(published).toBe(0);
      expect(tx.outboxEvent.update.mock.calls[0][0].data.lastError).toContain('task.mystery');
    });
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
      tx.$queryRaw.mockResolvedValue([row({ attempts })]);
      kafka.publish.mockRejectedValue(new Error('broker unavailable'));

      await relay.processBatch();

      const data = tx.outboxEvent.update.mock.calls[0][0].data;
      expect(data.nextAttemptAt).toEqual(new Date(NOW + delay));
      expect(data).not.toHaveProperty('failedAt');
    });

    it('claims only rows that are due', async () => {
      tx.$queryRaw.mockResolvedValue([]);

      await relay.processBatch();

      const sql = (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
      expect(sql).toContain('("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now())');
    });

    it('does not dead-letter a row through a burst of 10 consecutive failures', async () => {
      kafka.publish.mockRejectedValue(new Error('broker down'));

      for (let attempts = 0; attempts < 10; attempts++) {
        tx.$queryRaw.mockResolvedValue([row({ attempts })]);
        await relay.processBatch();
      }

      expect(tx.outboxEvent.update).toHaveBeenCalledTimes(10);
      for (const [call] of tx.outboxEvent.update.mock.calls) {
        expect(call.data).not.toHaveProperty('failedAt');
        expect(call.data.nextAttemptAt).toBeInstanceOf(Date);
      }
    });

    it('does not set a next attempt on the dead-lettering failure', async () => {
      tx.$queryRaw.mockResolvedValue([row({ attempts: 23 })]);
      kafka.publish.mockRejectedValue(new Error('poison'));

      await relay.processBatch();

      const data = tx.outboxEvent.update.mock.calls[0][0].data;
      expect(data.failedAt).toEqual(expect.any(Date));
      expect(data).not.toHaveProperty('nextAttemptAt');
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
