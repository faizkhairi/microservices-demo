import { OutboxRelayService } from './outbox-relay.service';
import * as outboxConfig from './outbox-config';

const { loadOutboxConfig } = outboxConfig;

describe('validateOutboxConfig with non-finite numbers', () => {
  const base = loadOutboxConfig({});
  // [field, variable name, smallest allowed value]
  const settings = [
    ['batchSize', 'OUTBOX_BATCH_SIZE', 1],
    ['intervalMs', 'OUTBOX_POLL_INTERVAL_MS', 100],
    ['maxAttempts', 'OUTBOX_MAX_ATTEMPTS', 1],
    ['backoffBaseMs', 'OUTBOX_BACKOFF_BASE_MS', 1],
    ['backoffCapMs', 'OUTBOX_BACKOFF_CAP_MS', 1],
    ['publishTimeoutMs', 'OUTBOX_PUBLISH_TIMEOUT_MS', 1],
    ['retentionHours', 'OUTBOX_RETENTION_HOURS', 1],
  ] as const;
  const cases = settings.flatMap(([field, env, min]) =>
    [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN].map((value) => [field, env, min, value] as const),
  );

  // Some of these also trip another rule (a cap below the base, a timer bound).
  // The exact message pins the per-setting rule itself, so the case would turn
  // red if that rule were removed and only the other one remained.
  it.each(cases)('rejects %s (%s, minimum %i) = %p with the per-setting message', (field, env, min, value) => {
    expect(() => outboxConfig.validateOutboxConfig({ ...base, [field]: value })).toThrow(
      `${env} must be an integer >= ${min} (got ${value})`,
    );
  });
});

describe('outbox configuration validation', () => {
  it('accepts the defaults', () => {
    expect(() => loadOutboxConfig({})).not.toThrow();
  });

  it('accepts the smallest allowed values', () => {
    expect(() =>
      loadOutboxConfig({
        OUTBOX_BATCH_SIZE: '1',
        OUTBOX_POLL_INTERVAL_MS: '100',
        OUTBOX_MAX_ATTEMPTS: '1',
        OUTBOX_PUBLISH_TIMEOUT_MS: '1',
        OUTBOX_BACKOFF_BASE_MS: '1',
        OUTBOX_BACKOFF_CAP_MS: '1',
        OUTBOX_RETENTION_HOURS: '1',
      }),
    ).not.toThrow();
  });

  it.each([
    ['OUTBOX_BATCH_SIZE', '0'],
    ['OUTBOX_BATCH_SIZE', '-5'],
    ['OUTBOX_BATCH_SIZE', 'many'],
    ['OUTBOX_BATCH_SIZE', '2.5'],
    ['OUTBOX_POLL_INTERVAL_MS', '99'],
    ['OUTBOX_POLL_INTERVAL_MS', '0'],
    ['OUTBOX_MAX_ATTEMPTS', '0'],
    ['OUTBOX_PUBLISH_TIMEOUT_MS', '0'],
    ['OUTBOX_PUBLISH_TIMEOUT_MS', '-1'],
    ['OUTBOX_BACKOFF_BASE_MS', '0'],
    ['OUTBOX_RETENTION_HOURS', '0'],
  ])('rejects %s=%s and names the variable', (name, value) => {
    expect(() => loadOutboxConfig({ [name]: value })).toThrow(
      new RegExp(`Invalid outbox configuration: .*${name}`),
    );
  });

  it('rejects a backoff cap below the base', () => {
    expect(() =>
      loadOutboxConfig({ OUTBOX_BACKOFF_BASE_MS: '5000', OUTBOX_BACKOFF_CAP_MS: '1000' }),
    ).toThrow(/OUTBOX_BACKOFF_CAP_MS.*>= OUTBOX_BACKOFF_BASE_MS/);
  });

  it('reports every problem at once', () => {
    expect(() =>
      loadOutboxConfig({ OUTBOX_BATCH_SIZE: '0', OUTBOX_MAX_ATTEMPTS: '0' }),
    ).toThrow(/OUTBOX_BATCH_SIZE.*OUTBOX_MAX_ATTEMPTS/);
  });

  // setTimeout and setInterval treat anything above 2^31 - 1 ms (about 24.8
  // days) as 1 ms, so an over-large value would silently become a hot loop.
  describe('timer limit (2147483647 ms)', () => {
    const MAX = '2147483647';
    const OVER = '2147483648';

    it.each([
      ['OUTBOX_POLL_INTERVAL_MS'],
      ['OUTBOX_BACKOFF_CAP_MS'],
      ['OUTBOX_PUBLISH_TIMEOUT_MS'],
      ['OUTBOX_RETENTION_HOURS'],
    ])('rejects a finite %s above the limit', (name) => {
      expect(() => loadOutboxConfig({ [name]: OVER })).toThrow(new RegExp(`${name}.*2147483647`));
    });

    it('accepts the poll interval, backoff cap and retention exactly at the limit', () => {
      expect(() =>
        loadOutboxConfig({
          OUTBOX_POLL_INTERVAL_MS: MAX,
          OUTBOX_BACKOFF_CAP_MS: MAX,
          OUTBOX_RETENTION_HOURS: MAX,
        }),
      ).not.toThrow();
    });

    it('rejects a publish timeout whose transaction timeout would pass the limit', () => {
      // The row transaction outlasts the publish by TRANSACTION_MARGIN_MS.
      expect(() => loadOutboxConfig({ OUTBOX_PUBLISH_TIMEOUT_MS: MAX })).toThrow(
        /OUTBOX_PUBLISH_TIMEOUT_MS.*transaction timeout/,
      );
      const largest = String(2147483647 - outboxConfig.TRANSACTION_MARGIN_MS);
      expect(() => loadOutboxConfig({ OUTBOX_PUBLISH_TIMEOUT_MS: largest })).not.toThrow();
    });
  });

  describe('at service startup', () => {
    const original = process.env.OUTBOX_BATCH_SIZE;
    afterEach(() => {
      if (original === undefined) delete process.env.OUTBOX_BATCH_SIZE;
      else process.env.OUTBOX_BATCH_SIZE = original;
    });

    it('OUTBOX_BATCH_SIZE=0 fails the relay at construction instead of spinning in the drain loop', () => {
      process.env.OUTBOX_BATCH_SIZE = '0';

      expect(() => new OutboxRelayService({} as any, {} as any, {} as any)).toThrow(
        /OUTBOX_BATCH_SIZE must be an integer >= 1 \(got 0\)/,
      );
    });
  });
});
