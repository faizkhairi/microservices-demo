import { context, propagation, trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { startTracing } from '../tracing';
import { injectTraceContext } from './trace-context';

// A provider only exists when at least one span processor is configured; spans
// are not exported in these tests.
const noopProcessor = {
  onStart: () => undefined,
  onEnd: () => undefined,
  forceFlush: async () => undefined,
  shutdown: async () => undefined,
};

describe('injectTraceContext', () => {
  const data = { userId: 'u1', taskId: 't1', title: 'Write tests' };

  it('returns the job data unchanged when there is no active span', () => {
    expect(injectTraceContext(data)).toEqual(data);
    expect(injectTraceContext(data)).not.toHaveProperty('traceContext');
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

    it('copies the active trace context into the job data', () => {
      const tracer = trace.getTracer('test');

      const { result, ctx } = tracer.startActiveSpan('create task', (span) => {
        const out = injectTraceContext(data);
        const sc = span.spanContext();
        span.end();
        return { result: out, ctx: sc };
      });

      expect(result).toEqual(expect.objectContaining(data));
      expect(result.traceContext?.traceparent).toBe(
        `00-${ctx.traceId}-${ctx.spanId}-01`,
      );
    });

    it('never copies baggage into the job data', () => {
      const baggage = propagation.createBaggage({
        'user.email': { value: 'someone@example.com' },
      });
      const baggageContext = propagation.setBaggage(context.active(), baggage);

      const result = trace.getTracer('test').startActiveSpan('p', {}, baggageContext, (active) => {
        const out = injectTraceContext(data);
        active.end();
        return out;
      });

      // Guard against a vacuous pass: the propagator really does emit baggage.
      const carrier: Record<string, string> = {};
      propagation.inject(baggageContext, carrier);
      expect(carrier.baggage).toContain('user.email');

      expect(Object.keys(result.traceContext ?? {}).sort()).toEqual(['traceparent']);
      expect(JSON.stringify(result)).not.toContain('someone@example.com');
    });

    it('keeps the original job fields intact', () => {
      const result = trace.getTracer('test').startActiveSpan('p', (active) => {
        const out = injectTraceContext(data);
        active.end();
        return out;
      });
      expect(result.userId).toBe('u1');
      expect(result.taskId).toBe('t1');
      expect(result.title).toBe('Write tests');
    });
  });
});
