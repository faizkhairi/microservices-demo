import { Injectable, Logger } from '@nestjs/common';
import * as CircuitBreaker from 'opossum';
import { ProxyResult, UpstreamResponseError } from './upstream-response.error';

export interface CircuitState {
  name: string;
  state: 'closed' | 'open' | 'halfOpen';
  stats: {
    fires: number;
    successes: number;
    failures: number;
    fallbacks: number;
    rejects: number;
    timeouts: number;
  };
}

/** Error codes that mean the call timed out or was aborted at its deadline. */
const TIMEOUT_CODES: ReadonlySet<string> = new Set(['ETIMEDOUT', 'ECONNABORTED', 'ERR_CANCELED']);

/** How long the breaker waits for an action before counting it as a timeout. */
export const BREAKER_TIMEOUT_MS = 5000;

@Injectable()
export class CircuitBreakerService {
  private readonly logger = new Logger(CircuitBreakerService.name);
  private readonly breakers = new Map<string, CircuitBreaker<any[], any>>();
  /** When each circuit last opened, to tell clients how long is left. */
  private readonly openedAt = new Map<string, number>();

  private readonly defaultOptions: CircuitBreaker.Options = {
    timeout: BREAKER_TIMEOUT_MS,    // 5s timeout per request
    errorThresholdPercentage: 50,   // open when more than 50% of requests fail
    resetTimeout: 30000,            // try again after 30s
    volumeThreshold: 10,            // minimum 10 requests before evaluating, so a few calls cannot open it
  };

  /**
   * Returns the breaker registered under `name`, creating it on first use.
   *
   * The breaker keeps the FIRST action it was created with. Later calls with
   * the same name reuse that action and ignore the one passed in, so the
   * action must be a stable function and everything that varies per request
   * must travel through the `args` of `fire()`. The same holds for
   * `overrides`: they apply to the first creation only.
   */
  getOrCreate(
    name: string,
    action: (...args: any[]) => Promise<any>,
    overrides: Partial<CircuitBreaker.Options> = {},
  ): CircuitBreaker<any[], any> {
    // An override that is explicitly undefined must not wipe a default.
    const defined = Object.fromEntries(
      Object.entries(overrides).filter(([, value]) => value !== undefined),
    );
    if (this.breakers.has(name) && Object.keys(defined).length > 0) {
      this.logger.warn(
        `Ignoring options (${Object.keys(defined).join(', ')}) for existing breaker ${name}: they apply when it is first created`,
      );
    }
    if (!this.breakers.has(name)) {
      // Built once: the breaker and the Retry-After countdown read the same value.
      const options: CircuitBreaker.Options = { ...this.defaultOptions, ...defined, name };
      const resetTimeout = options.resetTimeout ?? this.defaultOptions.resetTimeout!;
      const breaker = new CircuitBreaker(action, options);

      breaker.on('open', () => {
        this.openedAt.set(name, Date.now());
        this.logger.warn(`Circuit OPENED for: ${name}`);
      });
      breaker.on('close', () => this.logger.log(`Circuit CLOSED for: ${name}`));
      breaker.on('halfOpen', () => this.logger.log(`Circuit HALF-OPEN for: ${name}`));

      /**
       * Seconds until the breaker lets a probe through, for Retry-After: the
       * time left of resetTimeout since the circuit opened, rounded up and at
       * least 1. While half-open a probe is already in flight, so 1. Undefined
       * while the circuit is closed.
       *
       * This relies on opossum calling open() synchronously inside fail(),
       * before it runs the fallback: the call that trips the circuit then
       * already sees `opened` and an `openedAt` stamp. If a future opossum
       * defers that, the tripping call would lose its header; the tests that
       * expect Retry-After on the tripping 503 and 504 would go red.
       */
      const retryAfterSeconds = (): string | undefined => {
        if (breaker.halfOpen) return '1';
        if (!breaker.opened) return undefined;
        const openedAt = this.openedAt.get(name) ?? Date.now();
        const leftMs = openedAt + resetTimeout - Date.now();
        return String(Math.max(1, Math.ceil(leftMs / 1000)));
      };

      // opossum calls the fallback with the fire() args followed by the error.
      // It runs for every failed call as well as for calls rejected while the
      // circuit is open.
      breaker.fallback((...fallbackArgs: any[]): ProxyResult => {
        const err = fallbackArgs[fallbackArgs.length - 1];

        // The downstream answered 502, 503 or 504. The breaker has already
        // counted it as a failure; relay the real response to the client.
        if (err instanceof UpstreamResponseError) {
          return err.result;
        }

        // The call ran out of time: the breaker's own timeout, the client
        // deadline (AbortSignal, reported by axios as ERR_CANCELED) or axios
        // idle timeout. The downstream is slow, not refusing, so 504.
        if (TIMEOUT_CODES.has(err?.code)) {
          // The timeout that trips the circuit hints at the backoff, like a
          // tripping 503 does.
          const retryAfter = retryAfterSeconds();
          return {
            status: 504,
            data: {
              statusCode: 504,
              error: 'Gateway Timeout',
              message: `Service ${name} did not answer in time`,
            },
            ...(retryAfter ? { retryAfter } : {}),
          };
        }

        // opossum runs fail(), which opens the circuit once the threshold is
        // crossed, before it calls the fallback, so the call that trips the
        // circuit already reports 'open' (opossum lib/circuit.js, handleError).
        // A call rejected while the circuit is open or probing has EOPENBREAKER.
        const retryAfter =
          retryAfterSeconds() ?? (err?.code === 'EOPENBREAKER' ? '1' : undefined);
        return {
          status: 503,
          data: {
            statusCode: 503,
            error: 'Service Unavailable',
            message: `Service ${name} is currently unavailable`,
            circuit: breaker.opened ? 'open' : breaker.halfOpen ? 'halfOpen' : 'closed',
          },
          ...(retryAfter ? { retryAfter } : {}),
        };
      });

      this.breakers.set(name, breaker);
    }
    return this.breakers.get(name)!;
  }

  async fire(name: string, action: (...args: any[]) => Promise<any>, ...args: any[]): Promise<any> {
    const breaker = this.getOrCreate(name, action);
    return breaker.fire(...args);
  }

  getStates(): CircuitState[] {
    return Array.from(this.breakers.entries()).map(([name, breaker]) => ({
      name,
      state: breaker.opened ? 'open' : breaker.halfOpen ? 'halfOpen' : 'closed',
      stats: breaker.stats,
    }));
  }
}
