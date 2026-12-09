import { EventEmitter } from 'events';
import {
  APP_CLOSE_TIMEOUT_MS,
  REDACTED_QUERY_PARAMS,
  RedactingSpanExporter,
  SHUTDOWN_TIMEOUT_MS,
  createInstrumentations,
  redactSpan,
  redactText,
  registerShutdown,
  startTracing,
} from './tracing';

describe('startTracing', () => {
  it('is a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset', () => {
    expect(startTracing({}, {})).toBeUndefined();
  });

  it('is a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is empty', () => {
    expect(startTracing({}, { OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBeUndefined();
  });
});

describe('http instrumentation query redaction', () => {
  const httpInstrumentation = () => {
    const found = createInstrumentations().find(
      (i) => i.instrumentationName === '@opentelemetry/instrumentation-http',
    );
    if (!found) throw new Error('http instrumentation missing');
    return found.getConfig() as {
      redactedQueryParams?: string[];
      redactedQueryParamsServer?: string[];
    };
  };

  it('redacts the token query parameter on client and server spans', () => {
    const config = httpInstrumentation();
    expect(config.redactedQueryParams).toContain('token');
    expect(config.redactedQueryParamsServer).toContain('token');
  });
});

describe('redactText', () => {
  it.each(REDACTED_QUERY_PARAMS)('redacts the value of %s', (name) => {
    expect(redactText(`/path?keep=1&${name}=abc123&other=2`)).toBe(
      `/path?keep=1&${name}=REDACTED&other=2`,
    );
  });

  it('redacts a parameter at the start of a bare query string', () => {
    expect(redactText('token=abc&keep=1')).toBe('token=REDACTED&keep=1');
    expect(redactText('?token=abc')).toBe('?token=REDACTED');
  });

  it('redacts inside a longer message', () => {
    expect(redactText('connect failed for http://h/x?token=abc.def (ECONNREFUSED)')).toBe(
      'connect failed for http://h/x?token=REDACTED (ECONNREFUSED)',
    );
  });

  it('matches the parameter name case-insensitively', () => {
    expect(redactText('/x?Token=abc')).toBe('/x?Token=REDACTED');
  });

  it('leaves other parameters and look-alike names alone', () => {
    const text = '/x?keep=1&mytoken=abc&tokens=2&design=3';
    expect(redactText(text)).toBe(text);
  });
});

describe('redactSpan', () => {
  const SECRET = 'jwt-secret-value-123';

  it('scrubs the name, attributes, events, links and status message', () => {
    const span = {
      name: `GET /x?token=${SECRET}`,
      attributes: {
        'url.full': `/x?token=${SECRET}&keep=1`,
        'url.query': `?token=${SECRET}`,
        list: [`a?token=${SECRET}`, 'b'],
        count: 3,
        flag: true,
      },
      events: [
        {
          name: `exception for ?token=${SECRET}`,
          attributes: {
            'exception.message': `failed /x?token=${SECRET}`,
            'exception.stacktrace': `Error: boom\n at /x?token=${SECRET}`,
          },
        },
      ],
      links: [{ attributes: { 'url.full': `/y?sig=${SECRET}` } }],
      status: { code: 2, message: `bad /x?token=${SECRET}` },
    };

    redactSpan(span as never);

    expect(JSON.stringify(span)).not.toContain(SECRET);
    expect(span.attributes['url.full']).toBe('/x?token=REDACTED&keep=1');
    expect(span.attributes.list).toEqual(['a?token=REDACTED', 'b']);
    expect(span.attributes.count).toBe(3);
    expect(span.attributes.flag).toBe(true);
    expect(span.status.code).toBe(2);
  });

  it('tolerates a span with no attributes, events, links or status message', () => {
    const span = { name: 'plain' };
    expect(() => redactSpan(span as never)).not.toThrow();
    expect(span.name).toBe('plain');
  });
});

describe('RedactingSpanExporter', () => {
  it('scrubs spans before the wrapped exporter sees them', () => {
    const exported: unknown[] = [];
    const inner = {
      export: jest.fn((spans: unknown[], done: (r: { code: number }) => void) => {
        exported.push(JSON.stringify(spans));
        done({ code: 0 });
      }),
      shutdown: jest.fn().mockResolvedValue(undefined),
      forceFlush: jest.fn().mockResolvedValue(undefined),
    };
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    exporter.export(
      [{ name: 'n', attributes: { 'url.full': '/x?token=s3cret&keep=1' } }] as never,
      done,
    );

    expect(String(exported[0])).toContain('token=REDACTED&keep=1');
    expect(String(exported[0])).not.toContain('s3cret');
    expect(done).toHaveBeenCalledWith({ code: 0 });
  });

  it('passes shutdown and forceFlush through', async () => {
    const inner = {
      export: jest.fn(),
      shutdown: jest.fn().mockResolvedValue(undefined),
      forceFlush: jest.fn().mockResolvedValue(undefined),
    };
    const exporter = new RedactingSpanExporter(inner as never);

    await exporter.shutdown();
    await exporter.forceFlush();

    expect(inner.shutdown).toHaveBeenCalledTimes(1);
    expect(inner.forceFlush).toHaveBeenCalledTimes(1);
  });
});

describe('registerShutdown', () => {
  const makeProc = () =>
    Object.assign(new EventEmitter(), { exit: jest.fn() }) as EventEmitter & {
      exit: jest.Mock;
    };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    errorSpy.mockRestore();
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ])('closes the app, flushes spans and exits 128+n on %s', async (signal, code) => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, []);

    proc.emit(signal);
    await settle();

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(code);
  });

  it('closes the app before it flushes spans, and flushes before it exits', async () => {
    const proc = makeProc();
    const order: string[] = [];
    const sdk = {
      shutdown: jest.fn(async () => {
        order.push('flush');
      }),
    };
    proc.exit.mockImplementation(() => order.push('exit'));
    const hooks = [
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('close');
      },
    ];
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, hooks);

    proc.emit('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(order).toEqual(['close', 'flush', 'exit']);
  });

  it('still flushes and exits 1 when closing the app fails', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [() => Promise.reject(new Error('close'))]);

    proc.emit('SIGTERM');
    await settle();

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('runs the hooks and exits when tracing is off (no sdk)', async () => {
    const proc = makeProc();
    const hook = jest.fn().mockResolvedValue(undefined);
    registerShutdown(undefined, proc, SHUTDOWN_TIMEOUT_MS, [hook]);

    proc.emit('SIGINT');
    await settle();

    expect(hook).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(130);
  });

  it('shuts down once when both signals arrive', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    const hook = jest.fn().mockResolvedValue(undefined);
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [hook]);

    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    await settle();

    expect(hook).toHaveBeenCalledTimes(1);
    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('still exits when the exporter hangs', async () => {
    jest.useFakeTimers();
    const proc = makeProc();
    const sdk = { shutdown: jest.fn(() => new Promise<void>(() => undefined)) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, []);

    proc.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
    expect(proc.exit).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(proc.exit).toHaveBeenCalledWith(143);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('gives up on an app that never closes, then flushes and exits 1', async () => {
    jest.useFakeTimers();
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [() => new Promise(() => undefined)]);

    proc.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(APP_CLOSE_TIMEOUT_MS - 1);
    expect(sdk.shutdown).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('still exits when shutdown rejects', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockRejectedValue(new Error('boom')) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, []);

    proc.emit('SIGTERM');
    await settle();

    expect(proc.exit).toHaveBeenCalledWith(143);
  });
});
