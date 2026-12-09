import { context, propagation } from '@opentelemetry/api';

/** W3C trace context headers (traceparent, tracestate) as a plain object. */
export type TraceCarrier = Record<string, string>;

const PROPAGATED_KEYS = ['traceparent', 'tracestate'] as const;

/**
 * BullMQ has no auto-instrumentation, so the trace is carried by hand: the
 * active trace context is copied into the job data under `traceContext`, and
 * the queue worker restores it (see queue-worker trace-context.ts).
 *
 * Only `traceparent` and `tracestate` are copied. Baggage is dropped on
 * purpose: it can carry arbitrary caller-supplied key/value pairs, and job data
 * is persisted in Redis and visible to anyone who can read the queue.
 *
 * When tracing is off there is no active span, nothing is injected, and the
 * job data is returned unchanged.
 */
export function injectTraceContext<T extends object>(
  data: T,
): T & { traceContext?: TraceCarrier } {
  const injected: TraceCarrier = {};
  propagation.inject(context.active(), injected);

  const carrier: TraceCarrier = {};
  for (const key of PROPAGATED_KEYS) {
    if (injected[key]) carrier[key] = injected[key];
  }
  return Object.keys(carrier).length > 0
    ? { ...data, traceContext: carrier }
    : data;
}
