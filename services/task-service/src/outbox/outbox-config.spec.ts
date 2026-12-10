import { backoffDelayMs, loadOutboxConfig } from './outbox-config';

describe('loadOutboxConfig', () => {
  it('uses the documented defaults', () => {
    expect(loadOutboxConfig({})).toEqual({
      batchSize: 50,
      intervalMs: 1000,
      maxAttempts: 24,
      backoffBaseMs: 1000,
      backoffCapMs: 300000,
      publishTimeoutMs: 5000,
      retentionHours: 168,
    });
  });

  it('reads overrides from the environment', () => {
    const config = loadOutboxConfig({
      OUTBOX_BATCH_SIZE: '5',
      OUTBOX_POLL_INTERVAL_MS: '250',
      OUTBOX_MAX_ATTEMPTS: '3',
      OUTBOX_BACKOFF_BASE_MS: '10',
      OUTBOX_BACKOFF_CAP_MS: '100',
      OUTBOX_PUBLISH_TIMEOUT_MS: '750',
      OUTBOX_RETENTION_HOURS: '24',
    });
    expect(config).toEqual({
      batchSize: 5,
      intervalMs: 250,
      maxAttempts: 3,
      backoffBaseMs: 10,
      backoffCapMs: 100,
      publishTimeoutMs: 750,
      retentionHours: 24,
    });
  });
});

describe('backoffDelayMs', () => {
  it.each([
    [0, 1000],
    [1, 2000],
    [2, 4000],
    [8, 256000],
    [9, 300000],
    [30, 300000],
    [2000, 300000],
  ])('waits %i failures -> %i ms with the default base and cap', (failures, expected) => {
    expect(backoffDelayMs(failures, 1000, 300000)).toBe(expected);
  });

  it('keeps retrying for more than an hour under the default attempt limit', () => {
    const { maxAttempts, backoffBaseMs, backoffCapMs } = loadOutboxConfig({});
    let total = 0;
    // The last attempt dead-letters, so only maxAttempts - 1 waits happen.
    for (let failures = 0; failures < maxAttempts - 1; failures++) {
      total += backoffDelayMs(failures, backoffBaseMs, backoffCapMs);
    }
    // 511 s for the first nine waits, then 14 waits at the 300 s cap.
    expect(total).toBe(4_711_000);
    expect(total).toBeGreaterThanOrEqual(3_600_000);
  });
});
