/**
 * Relay settings, read from the environment.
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

const toInt = (value: string | undefined, fallback: number): number =>
  value === undefined || value === '' ? fallback : parseInt(value, 10);

export function loadOutboxConfig(env: NodeJS.ProcessEnv = process.env): OutboxConfig {
  return {
    batchSize: toInt(env.OUTBOX_BATCH_SIZE, 50),
    intervalMs: toInt(env.OUTBOX_POLL_INTERVAL_MS, 1000),
    maxAttempts: toInt(env.OUTBOX_MAX_ATTEMPTS, 24),
    backoffBaseMs: toInt(env.OUTBOX_BACKOFF_BASE_MS, 1000),
    backoffCapMs: toInt(env.OUTBOX_BACKOFF_CAP_MS, 300_000),
    publishTimeoutMs: toInt(env.OUTBOX_PUBLISH_TIMEOUT_MS, 5000),
    retentionHours: toInt(env.OUTBOX_RETENTION_HOURS, 168),
  };
}

/** Wait before the next attempt, given how many attempts have already failed. */
export function backoffDelayMs(failures: number, baseMs: number, capMs: number): number {
  return Math.min(baseMs * 2 ** failures, capMs);
}
