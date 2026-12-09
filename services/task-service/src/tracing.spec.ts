import {
  REDACTED_QUERY_PARAMS,
  createInstrumentations,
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
