import { context, propagation } from '@opentelemetry/api';

/** W3C trace context headers (traceparent, tracestate) as a plain object. */
export type TraceCarrier = Record<string, string>;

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
  const carrier: TraceCarrier = {};
  propagation.inject(context.active(), carrier);
  return Object.keys(carrier).length > 0
    ? { ...data, traceContext: carrier }
    : data;
}
