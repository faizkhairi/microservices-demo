import { EventEmitter } from 'events';
import {
  REDACTED_QUERY_PARAMS,
  SHUTDOWN_TIMEOUT_MS,
  createInstrumentations,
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

  it('keeps the library defaults, because setting the list replaces them', () => {
    expect(REDACTED_QUERY_PARAMS).toEqual(
      expect.arrayContaining(['sig', 'X-Amz-Signature', 'X-Goog-Signature']),
    );
  });
});

describe('registerShutdown', () => {
  const makeProc = () =>
    Object.assign(new EventEmitter(), { exit: jest.fn() }) as EventEmitter & {
      exit: jest.Mock;
    };

  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    errorSpy.mockRestore();
  });

  it.each(['SIGTERM', 'SIGINT'])('flushes and exits 0 on %s', async (signal) => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc);

    proc.emit(signal);
    await new Promise((resolve) => setImmediate(resolve));

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(0);
  });

  it('shuts down once when both signals arrive', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc);

    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
  });

  it('still exits when the exporter hangs', async () => {
    jest.useFakeTimers();
    const proc = makeProc();
    const sdk = { shutdown: jest.fn(() => new Promise<void>(() => undefined)) };
    registerShutdown(sdk, proc);

    proc.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
    expect(proc.exit).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(proc.exit).toHaveBeenCalledWith(0);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('still exits when shutdown rejects', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockRejectedValue(new Error('boom')) };
    registerShutdown(sdk, proc);

    proc.emit('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));

    expect(proc.exit).toHaveBeenCalledWith(0);
  });
});
