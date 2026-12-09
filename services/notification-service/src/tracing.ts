import { NodeSDK, NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

const DEFAULT_SERVICE_NAME = 'notification-service';

/**
 * Query parameters whose value is replaced with REDACTED on http spans.
 *
 * `token` carries the JWT in the Socket.IO handshake (`?token=`), so it must
 * never reach a trace backend. Setting this list replaces the library default,
 * so the default names (signed-URL parameters) are repeated here.
 */
export const REDACTED_QUERY_PARAMS = [
  'token',
  'sig',
  'Signature',
  'AWSAccessKeyId',
  'X-Goog-Signature',
  'X-Amz-Signature',
  'X-Amz-Credential',
  'X-Amz-Security-Token',
];

/** Upper bound on flushing spans at exit, so a hung exporter cannot block it. */
export const SHUTDOWN_TIMEOUT_MS = 5000;

export function createInstrumentations() {
  return getNodeAutoInstrumentations({
    // Filesystem, DNS and socket spans drown out the request spans.
    '@opentelemetry/instrumentation-fs': { enabled: false },
    '@opentelemetry/instrumentation-dns': { enabled: false },
    '@opentelemetry/instrumentation-net': { enabled: false },
    '@opentelemetry/instrumentation-http': {
      // Outgoing (client) and incoming (server) spans are configured separately.
      redactedQueryParams: REDACTED_QUERY_PARAMS,
      redactedQueryParamsServer: REDACTED_QUERY_PARAMS,
    },
  });
}

/**
 * Flushes buffered spans and exits on SIGTERM or SIGINT. The flush is bounded
 * by SHUTDOWN_TIMEOUT_MS: the process exits even when the collector is down
 * and the exporter never answers.
 */
export function registerShutdown(
  sdk: { shutdown(): Promise<void> },
  proc: {
    once(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
    exit(code?: number): unknown;
  } = process,
  timeoutMs: number = SHUTDOWN_TIMEOUT_MS,
): void {
  let shuttingDown = false;

  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${timeoutMs} ms`)),
        timeoutMs,
      );
    });

    Promise.race([sdk.shutdown(), timeout])
      .catch((err) => console.error('OpenTelemetry shutdown failed', err))
      .finally(() => {
        clearTimeout(timer);
        proc.exit(0);
      });
  };

  proc.once('SIGTERM', onSignal);
  proc.once('SIGINT', onSignal);
}

/**
 * Starts OpenTelemetry tracing when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 * Without it this is a no-op, so local runs and unit tests are unaffected.
 *
 * Must run before the application modules load (see tracing-init.ts), so the
 * http, express, nestjs-core, ioredis and kafkajs instrumentations can patch
 * them.
 *
 * `overrides` lets tests swap the exporter for an in-memory one and pass a
 * fake environment.
 */
export function startTracing(
  overrides: Partial<NodeSDKConfiguration> = {},
  env: NodeJS.ProcessEnv = process.env,
): NodeSDK | undefined {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    return undefined;
  }

  const sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME,
    // The exporter reads OTEL_EXPORTER_OTLP_ENDPOINT itself and appends /v1/traces.
    traceExporter: overrides.spanProcessors ? undefined : new OTLPTraceExporter(),
    instrumentations: [createInstrumentations()],
    ...overrides,
  });
  sdk.start();

  registerShutdown(sdk);

  return sdk;
}
