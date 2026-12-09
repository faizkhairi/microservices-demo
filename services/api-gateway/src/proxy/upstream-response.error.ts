/** A response received from a downstream service, ready to relay to the client. */
export interface ProxyResult {
  status: number;
  data: unknown;
}

/**
 * Thrown inside the circuit breaker action when a downstream service answers
 * 502, 503 or 504, the statuses that mean the service or its upstream is
 * unavailable. Throwing makes the breaker count the call as a failure. The
 * breaker fallback then unwraps the error and relays the original response,
 * so the client still sees the real status instead of a generic one.
 * Other 5xx answers (such as a 500 caused by one bad request) are not
 * failures of the service and are relayed without being thrown.
 */
export class UpstreamResponseError extends Error {
  constructor(public readonly result: ProxyResult) {
    super(`Upstream responded with ${result.status}`);
    this.name = 'UpstreamResponseError';
  }
}
