import { Context, ROOT_CONTEXT, context, propagation } from '@opentelemetry/api';

/** W3C trace context headers (traceparent, tracestate) as a plain object. */
export type TraceCarrier = Record<string, string>;

const PROPAGATED_KEYS = ['traceparent', 'tracestate'] as const;

/**
 * The active trace context as a carrier holding only `traceparent` and
 * `tracestate`. Baggage is dropped on purpose: it can carry arbitrary
 * caller-supplied key/value pairs, and carriers end up in Redis job data and
 * in database rows.
 *
 * Empty when tracing is off or there is no active span.
 */
export function currentTraceCarrier(): TraceCarrier {
  const injected: TraceCarrier = {};
  propagation.inject(context.active(), injected);

  const carrier: TraceCarrier = {};
  for (const key of PROPAGATED_KEYS) {
    if (injected[key]) carrier[key] = injected[key];
  }
  return carrier;
}

/**
 * Rebuilds a context from a stored carrier (see currentTraceCarrier). A missing
 * or empty carrier yields the root context, i.e. no parent.
 */
export function contextFromCarrier(carrier?: TraceCarrier | null): Context {
  return propagation.extract(ROOT_CONTEXT, carrier ?? {});
}

/**
 * BullMQ has no auto-instrumentation, so the trace is carried by hand: the
 * active trace context is copied into the job data under `traceContext`, and
 * the queue worker restores it (see queue-worker trace-context.ts).
 *
 * When tracing is off there is no active span, nothing is injected, and the
 * job data is returned unchanged.
 */
export function injectTraceContext<T extends object>(
  data: T,
): T & { traceContext?: TraceCarrier } {
  const carrier = currentTraceCarrier();
  return Object.keys(carrier).length > 0
    ? { ...data, traceContext: carrier }
    : data;
}
