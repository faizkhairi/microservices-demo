/** A response received from a downstream service, ready to relay to the client. */
export interface ProxyResult {
  status: number;
  data: unknown;
}

/**
 * Thrown inside the circuit breaker action when a downstream service answers
 * with a 5xx. Throwing makes the breaker count the call as a failure. The
 * breaker fallback then unwraps the error and relays the original response,
 * so the client still sees the real 5xx instead of a generic one.
 */
export class UpstreamResponseError extends Error {
  constructor(public readonly result: ProxyResult) {
    super(`Upstream responded with ${result.status}`);
    this.name = 'UpstreamResponseError';
  }
}
