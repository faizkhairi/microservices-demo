import { trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { Job } from 'bullmq';
import { startTracing } from '../tracing';
import { withJobSpan } from './trace-context';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';

const makeJob = (data: Record<string, unknown>) =>
  ({ id: 'job-1', name: 'task.created', data }) as unknown as Job;

// A provider only exists when at least one span processor is configured; spans
// are not exported in these tests.
const noopProcessor = {
  onStart: () => undefined,
  onEnd: () => undefined,
  forceFlush: async () => undefined,
  shutdown: async () => undefined,
};

describe('withJobSpan', () => {
  it('runs the function and returns its result when tracing is off', async () => {
    await expect(withJobSpan(makeJob({}), async () => 'done')).resolves.toBe('done');
  });

  it('rethrows errors so BullMQ can retry or fail the job', async () => {
    await expect(
      withJobSpan(makeJob({}), async () => {
        throw new Error('notification service down');
      }),
    ).rejects.toThrow('notification service down');
  });

  describe('with tracing started', () => {
    let sdk: NodeSDK;

    beforeAll(() => {
      sdk = startTracing(
        { spanProcessors: [noopProcessor], instrumentations: [] },
        { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' },
      )!;
    });

    afterAll(async () => {
      await sdk.shutdown();
    });

    it('continues the trace the producer stored in the job data', async () => {
      const job = makeJob({
        traceContext: { traceparent: `00-${TRACE_ID}-${SPAN_ID}-01` },
      });

      const seen = await withJobSpan(job, async () =>
        trace.getActiveSpan()?.spanContext(),
      );

      expect(seen?.traceId).toBe(TRACE_ID);
      expect(seen?.spanId).not.toBe(SPAN_ID); // a new child span, not the parent
    });

    it('starts a fresh trace for a job without trace data', async () => {
      const seen = await withJobSpan(makeJob({}), async () =>
        trace.getActiveSpan()?.spanContext(),
      );

      expect(seen?.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(seen?.traceId).not.toBe(TRACE_ID);
    });

    it('ignores a malformed traceparent instead of failing the job', async () => {
      const job = makeJob({ traceContext: { traceparent: 'garbage' } });

      await expect(withJobSpan(job, async () => 'ok')).resolves.toBe('ok');
    });
  });
});
