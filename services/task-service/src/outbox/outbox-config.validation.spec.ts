import { OutboxRelayService } from './outbox-relay.service';
import * as outboxConfig from './outbox-config';

const { loadOutboxConfig } = outboxConfig;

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

  it('requires the publish timeout to stay below the transaction timeout', () => {
    const valid = loadOutboxConfig({});
    expect(() =>
      (outboxConfig as any).validateOutboxConfig({ ...valid, publishTimeoutMs: Number.POSITIVE_INFINITY }),
    ).toThrow(/OUTBOX_PUBLISH_TIMEOUT_MS/);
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
