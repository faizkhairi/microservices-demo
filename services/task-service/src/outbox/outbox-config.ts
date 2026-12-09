/**
 * Relay settings, read from the environment and validated at startup.
 *
 * Retry schedule. After a failed publish the row is retried after
 * `min(backoffBaseMs * 2^attempts, backoffCapMs)`, where `attempts` is the
 * number of failures so far. With the defaults (base 1 s, cap 300 s) the waits
 * after failures 1 to 9 are 1, 2, 4, 8, 16, 32, 64, 128 and 256 s, which add up
 * to 511 s; every later wait is the 300 s cap.
 *
 * A row is dead-lettered on its last allowed attempt, so N attempts leave N - 1
 * waits. The default of 24 attempts gives 23 waits:
 *   511 s + 14 * 300 s = 4711 s, about 78 minutes,
 * so a broker or Redis outage of an hour no longer dead-letters anything. (21
 * attempts would be the minimum for an hour: 511 s + 11 * 300 s = 3811 s.)
 */
export interface OutboxConfig {
  batchSize: number;
  intervalMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  /** Per-publish timeout. The row transaction timeout is this plus a margin. */
  publishTimeoutMs: number;
  /** Sent rows older than this are deleted. Dead-lettered rows are kept. */
  retentionHours: number;
}

/** setTimeout and setInterval overflow above this and fire after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Headroom on top of the publish timeout for the claim and the row update. */
export const TRANSACTION_MARGIN_MS = 5000;

/** Timeout of the per-row transaction: it must outlast the publish. */
export const transactionTimeoutMs = (config: Pick<OutboxConfig, 'publishTimeoutMs'>): number =>
  config.publishTimeoutMs + TRANSACTION_MARGIN_MS;

/**
 * Timeout of the replay CLI's transaction. Its lock read waits for a relay that
 * is publishing a later row of the task, and the relay holds that lock for up
 * to transactionTimeoutMs; the replay then needs a margin of its own for its
 * statements. Capped to the largest timer delay.
 */
export const replayTransactionTimeoutMs = (config: Pick<OutboxConfig, 'publishTimeoutMs'>): number =>
  Math.min(MAX_TIMER_MS, transactionTimeoutMs(config) + TRANSACTION_MARGIN_MS);

/** Unset or empty falls back; anything else must parse as a whole number or it is invalid (NaN). */
const toNumber = (value: string | undefined, fallback: number): number =>
  value === undefined || value.trim() === '' ? fallback : Number(value);

export function loadOutboxConfig(env: NodeJS.ProcessEnv = process.env): OutboxConfig {
  const config: OutboxConfig = {
    batchSize: toNumber(env.OUTBOX_BATCH_SIZE, 50),
    intervalMs: toNumber(env.OUTBOX_POLL_INTERVAL_MS, 1000),
    maxAttempts: toNumber(env.OUTBOX_MAX_ATTEMPTS, 24),
    backoffBaseMs: toNumber(env.OUTBOX_BACKOFF_BASE_MS, 1000),
    backoffCapMs: toNumber(env.OUTBOX_BACKOFF_CAP_MS, 300_000),
    publishTimeoutMs: toNumber(env.OUTBOX_PUBLISH_TIMEOUT_MS, 5000),
    retentionHours: toNumber(env.OUTBOX_RETENTION_HOURS, 168),
  };
  validateOutboxConfig(config);
  return config;
}

/**
 * The only settings the replay CLI needs: the retention window (for its
 * refusal) and the publish timeout (for its transaction timeout). Every other
 * variable is left out, so an unrelated bad value cannot abort a replay, and
 * the error lists only these two. With skipRetention the retention variable
 * is not read and retentionHours is null. With skipPublishTimeout the timeout
 * variable is not read either (a forced run takes no row lock, so the
 * transaction timeout is unused) and the default stands in.
 */
export function loadReplayConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { skipRetention?: boolean; skipPublishTimeout?: boolean } = {},
): Pick<OutboxConfig, 'publishTimeoutMs'> & { retentionHours: number | null } {
  const config = loadOutboxConfig({
    OUTBOX_PUBLISH_TIMEOUT_MS: options.skipPublishTimeout ? undefined : env.OUTBOX_PUBLISH_TIMEOUT_MS,
    OUTBOX_RETENTION_HOURS: options.skipRetention ? undefined : env.OUTBOX_RETENTION_HOURS,
  });
  return {
    publishTimeoutMs: config.publishTimeoutMs,
    retentionHours: options.skipRetention ? null : config.retentionHours,
  };
}

/**
 * Fails fast with every problem listed, so a bad value stops the service at
 * startup instead of misbehaving later (a batch size of 0 would make the drain
 * loop in the relay spin forever).
 */
export function validateOutboxConfig(config: OutboxConfig): void {
  const problems: string[] = [];
  const atLeast = (name: string, value: number, min: number) => {
    if (!Number.isInteger(value) || value < min) {
      problems.push(`${name} must be an integer >= ${min} (got ${value})`);
    }
  };

  atLeast('OUTBOX_BATCH_SIZE', config.batchSize, 1);
  atLeast('OUTBOX_POLL_INTERVAL_MS', config.intervalMs, 100);
  atLeast('OUTBOX_MAX_ATTEMPTS', config.maxAttempts, 1);
  atLeast('OUTBOX_BACKOFF_BASE_MS', config.backoffBaseMs, 1);
  atLeast('OUTBOX_BACKOFF_CAP_MS', config.backoffCapMs, 1);
  atLeast('OUTBOX_PUBLISH_TIMEOUT_MS', config.publishTimeoutMs, 1);
  atLeast('OUTBOX_RETENTION_HOURS', config.retentionHours, 1);

  // Timer-backed settings must fit in a 32-bit timer delay. Retention is in
  // hours and not a timer, but is held to the same bound so that the
  // millisecond cutoff stays a valid Date.
  const atMost = (name: string, value: number, max: number) => {
    if (Number.isInteger(value) && value > max) {
      problems.push(`${name} must be <= ${max} (got ${value})`);
    }
  };
  atMost('OUTBOX_POLL_INTERVAL_MS', config.intervalMs, MAX_TIMER_MS);
  atMost('OUTBOX_BACKOFF_CAP_MS', config.backoffCapMs, MAX_TIMER_MS);
  atMost('OUTBOX_RETENTION_HOURS', config.retentionHours, MAX_TIMER_MS);

  if (config.backoffCapMs < config.backoffBaseMs) {
    problems.push(
      `OUTBOX_BACKOFF_CAP_MS (${config.backoffCapMs}) must be >= OUTBOX_BACKOFF_BASE_MS (${config.backoffBaseMs})`,
    );
  }
  // The row transaction outlasts the publish by TRANSACTION_MARGIN_MS, and its
  // timeout is a timer too, so the publish timeout leaves room for the margin.
  if (Number.isInteger(config.publishTimeoutMs) && transactionTimeoutMs(config) > MAX_TIMER_MS) {
    problems.push(
      `OUTBOX_PUBLISH_TIMEOUT_MS (${config.publishTimeoutMs}) plus the ${TRANSACTION_MARGIN_MS} ms transaction margin ` +
        `must be <= ${MAX_TIMER_MS}, the largest timer delay; the transaction timeout would be ${transactionTimeoutMs(config)}`,
    );
  }

  if (problems.length > 0) {
    throw new Error(`Invalid outbox configuration: ${problems.join('; ')}`);
  }
}

/** Wait before the next attempt, given how many attempts have already failed. */
export function backoffDelayMs(failures: number, baseMs: number, capMs: number): number {
  return Math.min(baseMs * 2 ** failures, capMs);
}
