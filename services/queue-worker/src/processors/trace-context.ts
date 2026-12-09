import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  propagation,
  trace,
} from '@opentelemetry/api';
import { Job } from 'bullmq';

/**
 * Runs `fn` inside a consumer span that continues the trace stored in
 * `job.data.traceContext` by the task service. A job without trace data (an
 * older job, or tracing off on the producer) simply starts a new trace. With
 * no SDK registered the API is a no-op and `fn` runs unchanged.
 */
export function withJobSpan<T>(job: Job, fn: () => Promise<T>): Promise<T> {
  const parent = propagation.extract(ROOT_CONTEXT, job.data?.traceContext ?? {});
  const tracer = trace.getTracer('queue-worker');

  return tracer.startActiveSpan(
    `process ${job.name}`,
    { kind: SpanKind.CONSUMER, attributes: { 'messaging.system': 'bullmq' } },
    parent,
    async (span) => {
      try {
        return await fn();
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
