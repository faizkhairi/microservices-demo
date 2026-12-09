import { NodeSDK, NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

const DEFAULT_SERVICE_NAME = 'notification-service';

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
    instrumentations: [
      getNodeAutoInstrumentations({
        // Filesystem, DNS and socket spans drown out the request spans.
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
      }),
    ],
    ...overrides,
  });
  sdk.start();

  // Flush buffered spans before the process exits.
  process.once('SIGTERM', () => {
    sdk
      .shutdown()
      .catch((err) => console.error('OpenTelemetry shutdown failed', err))
      .finally(() => process.exit(0));
  });

  return sdk;
}
