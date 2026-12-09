import { context, trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';

// The queue service builds a BullMQ Queue in its constructor; swap it for a stub.
const add = jest.fn().mockResolvedValue({});
jest.mock('bullmq', () => ({ Queue: jest.fn().mockImplementation(() => ({ add })) }));

import { startTracing } from '../tracing';
import { TaskQueueService } from '../queue/task-queue.service';
import { OutboxRelayService, OutboxRow } from './outbox-relay.service';

const noopProcessor = {
  onStart: () => undefined,
  onEnd: () => undefined,
  forceFlush: async () => undefined,
  shutdown: async () => undefined,
};

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const TRACEPARENT = `00-${TRACE_ID}-b7ad6b7169203331-01`;

describe('outbox relay trace propagation', () => {
  let sdk: NodeSDK;
  let relay: OutboxRelayService;
  let tx: { $queryRaw: jest.Mock; outboxEvent: { update: jest.Mock } };
  let kafkaTraceIds: (string | undefined)[];

  const feed = (...rows: OutboxRow[]) => {
    const pending = [...rows];
    tx.$queryRaw.mockImplementation(async () => (pending.length ? [pending.shift()] : []));
  };

  const row = (over: Partial<OutboxRow>): OutboxRow => ({
    id: 'evt-1',
    channel: 'BULLMQ',
    eventType: 'task.created',
    aggregateId: 'task-1',
    payload: { userId: 'u1', taskId: 'task-1', title: 'Write tests' },
    attempts: 0,
    ...over,
  });

  beforeAll(() => {
    sdk = startTracing(
      { spanProcessors: [noopProcessor], instrumentations: [] },
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' },
    )!;
  });

  afterAll(async () => {
    await sdk.shutdown();
  });

  beforeEach(() => {
    add.mockClear();
    kafkaTraceIds = [];
    tx = { $queryRaw: jest.fn(), outboxEvent: { update: jest.fn().mockResolvedValue({}) } };
    const prisma = { $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)) };
    const kafka = {
      publish: jest.fn(async () => {
        kafkaTraceIds.push(trace.getSpanContext(context.active())?.traceId);
      }),
    };
    relay = new OutboxRelayService(prisma as any, new TaskQueueService(), kafka as any);
  });

  it('runs the BullMQ dispatch under the stored context, so the job carries the same trace id', async () => {
    feed(row({ traceContext: { traceparent: TRACEPARENT } }));

    // The relay runs from a timer: nothing is active here.
    expect(trace.getSpanContext(context.active())).toBeUndefined();
    await relay.processBatch();

    expect(add).toHaveBeenCalledTimes(1);
    const data = add.mock.calls[0][1];
    expect(data.traceContext.traceparent).toBe(TRACEPARENT);
    expect(Object.keys(data.traceContext)).not.toContain('baggage');
  });

  it('runs the Kafka publish under the stored context', async () => {
    feed(row({ channel: 'KAFKA', traceContext: { traceparent: TRACEPARENT } }));

    await relay.processBatch();

    expect(kafkaTraceIds).toEqual([TRACE_ID]);
  });

  it('still dispatches a row that has no trace context', async () => {
    feed(row({ id: 'evt-a', traceContext: null }), row({ id: 'evt-b', channel: 'KAFKA' }));

    const published = await relay.processBatch();

    expect(published).toBe(2);
    expect(add.mock.calls[0][1]).not.toHaveProperty('traceContext');
    expect(kafkaTraceIds).toEqual([undefined]);
  });
});
