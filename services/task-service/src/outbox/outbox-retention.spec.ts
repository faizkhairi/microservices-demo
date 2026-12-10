import { OutboxRelayService } from './outbox-relay.service';

const HOUR = 3_600_000;

describe('outbox retention', () => {
  let relay: OutboxRelayService;
  let prisma: { $transaction: jest.Mock; $executeRaw: jest.Mock };

  const sqlOf = (call: unknown[]) => (call[0] as TemplateStringsArray).join('?').replace(/\s+/g, ' ');

  beforeEach(() => {
    prisma = {
      $transaction: jest.fn((cb: (c: unknown) => unknown) =>
        cb({ $queryRaw: jest.fn().mockResolvedValue([]) }),
      ),
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    relay = new OutboxRelayService(prisma as any, {} as any, {} as any);
  });

  it('keeps sent rows for 168 hours by default', () => {
    expect(relay.config.retentionHours).toBe(168);
  });

  it('deletes only sent, not dead-lettered, rows older than the retention window', async () => {
    const now = 1_800_000_000_000;

    await relay.purgeIfDue(now);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$executeRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toContain('DELETE FROM "outbox_events"');
    expect(sql).toContain('"sentAt" IS NOT NULL');
    expect(sql).toContain('"failedAt" IS NULL');
    // Compared as UTC timestamps, so a non-UTC session TimeZone cannot shift it.
    expect(sql).toContain(`"sentAt" < (?::timestamptz AT TIME ZONE 'UTC')`);
    // Bounded: the subquery picks at most one batch of ids.
    expect(sql).toMatch(/WHERE "id" IN \( SELECT "id" FROM "outbox_events" WHERE .* LIMIT \?\)/);
    // Parameters: the cutoff (now - 168 h) and the batch size.
    expect(call[1]).toBe(new Date(now - 168 * HOUR).toISOString());
    expect(call[2]).toBe(1000);
  });

  it('runs at most once an hour', async () => {
    const t0 = 1_800_000_000_000;

    await relay.purgeIfDue(t0);
    await relay.purgeIfDue(t0 + 59 * 60_000);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);

    await relay.purgeIfDue(t0 + HOUR);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it('deletes in bounded batches until a short batch comes back', async () => {
    prisma.$executeRaw
      .mockResolvedValueOnce(1000)
      .mockResolvedValueOnce(1000)
      .mockResolvedValueOnce(300);

    const deleted = await relay.purgeIfDue(1_800_000_000_000);

    expect(deleted).toBe(2300);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
  });

  it('is triggered from the relay tick, and a purge error does not break the poll', async () => {
    prisma.$executeRaw.mockRejectedValue(new Error('purge failed'));

    await expect(relay.tick()).resolves.toBeUndefined();

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    // the poll itself still ran
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('does not purge on every tick', async () => {
    await relay.tick();
    await relay.tick();

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
