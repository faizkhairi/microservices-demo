import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { propagation, trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { TasksService } from './tasks.service';
import { PrismaService } from '../prisma/prisma.service';
import { TaskStatus } from './dto/create-task.dto';
import { startTracing } from '../tracing';

const noopProcessor = {
  onStart: () => undefined,
  onEnd: () => undefined,
  forceFlush: async () => undefined,
  shutdown: async () => undefined,
};

describe('TasksService outbox rows carry the active trace context', () => {
  let sdk: NodeSDK;
  let service: TasksService;
  let tx: any;

  beforeAll(() => {
    sdk = startTracing(
      { spanProcessors: [noopProcessor], instrumentations: [] },
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' },
    )!;
  });

  afterAll(async () => {
    await sdk.shutdown();
  });

  beforeEach(async () => {
    tx = {
      task: {
        create: jest.fn().mockResolvedValue({ id: 't1', userId: 'u1', title: 'x', status: TaskStatus.PENDING }),
        update: jest.fn().mockResolvedValue({ id: 't1', userId: 'u1', title: 'x', status: TaskStatus.PENDING }),
        delete: jest.fn().mockResolvedValue({}),
      },
      outboxEvent: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const prisma = {
      task: { findUnique: jest.fn().mockResolvedValue({ id: 't1', userId: 'u1', status: TaskStatus.PENDING }) },
      $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)),
    };
    const module = await Test.createTestingModule({
      providers: [
        TasksService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: { del: jest.fn(), get: jest.fn(), set: jest.fn() } },
      ],
    }).compile();
    service = module.get(TasksService);
  });

  const rowsWritten = () => tx.outboxEvent.createMany.mock.calls[0][0].data as any[];

  const underSpan = async (fn: () => Promise<unknown>) => {
    const span = trace.getTracer('test').startSpan('http request');
    const { context: ctxApi } = await import('@opentelemetry/api');
    const ctx = trace.setSpan(ctxApi.active(), span);
    try {
      await ctxApi.with(ctx, fn);
    } finally {
      span.end();
    }
    return span.spanContext();
  };

  it.each([
    ['create', () => service.create('u1', { title: 'x' } as any)],
    ['update', () => service.update('t1', 'u1', { title: 'y' })],
    ['remove', () => service.remove('t1', 'u1')],
  ])('%s stores traceparent on every row written in the transaction', async (_name, call) => {
    const sc = await underSpan(call);

    const rows = rowsWritten();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.traceContext.traceparent).toBe(`00-${sc.traceId}-${sc.spanId}-01`);
    }
  });

  it('stores no baggage, even when the caller supplied some', async () => {
    const bag = propagation.createBaggage({ 'user.email': { value: 'a@example.com' } });
    const { context: ctxApi } = await import('@opentelemetry/api');
    const withBag = propagation.setBaggage(ctxApi.active(), bag);

    await ctxApi.with(withBag, () =>
      underSpan(() => service.create('u1', { title: 'x' } as any)),
    );

    for (const r of rowsWritten()) {
      expect(Object.keys(r.traceContext)).not.toContain('baggage');
      expect(JSON.stringify(r)).not.toContain('a@example.com');
    }
  });

  it('omits traceContext when there is no active span', async () => {
    await service.create('u1', { title: 'x' } as any);

    for (const r of rowsWritten()) {
      expect(r).not.toHaveProperty('traceContext');
    }
  });
});
