import {
  REDACTED_QUERY_PARAMS,
  createInstrumentations,
  startTracing,
} from './tracing';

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
