import { constants as osConstants } from 'os';
import { NodeSDK, NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

const DEFAULT_SERVICE_NAME = 'notification-service';

type SpanExporterLike = NonNullable<NodeSDKConfiguration['traceExporter']>;
type ReadableSpanLike = Parameters<SpanExporterLike['export']>[0][number];

/**
 * Query parameters whose value is scrubbed from every span.
 *
 * `token` carries the JWT in the Socket.IO handshake (`?token=`), so it must
 * never reach a trace backend. The rest are signed-URL parameters. This list is
 * ours: setting it on the http instrumentation replaces that library's own
 * default list, so the signed-URL names are repeated here on purpose.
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

export const REDACTED = 'REDACTED';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A parameter name at the start of the text or after a URL separator, a space
// or a quote, followed by `=` and a value that runs to the next separator.
const SENSITIVE_PARAM = new RegExp(
  `(^|[?&;\\s"'(])(${REDACTED_QUERY_PARAMS.map(escapeRegExp).join('|')})=[^&#\\s"')]*`,
  'gi',
);

/** Replaces the value of every sensitive query parameter found in `text`. */
export function redactText(text: string): string {
  return text.replace(SENSITIVE_PARAM, `$1$2=${REDACTED}`);
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  return value;
}

function redactAttributes(attributes: Record<string, unknown> | undefined): void {
  if (!attributes) return;
  for (const key of Object.keys(attributes)) {
    attributes[key] = redactValue(attributes[key]);
  }
}

/**
 * Scrubs one finished span in place: its name, every string attribute, event
 * names and attributes (exception messages and stack traces live there), link
 * attributes and the status message. The http instrumentation redacts only its
 * own attributes; other instrumentations (nestjs-core request spans, undici)
 * copy the raw URL, so this runs on everything that leaves the process.
 */
export function redactSpan(span: ReadableSpanLike): void {
  const mutable = span as unknown as {
    name: string;
    attributes?: Record<string, unknown>;
    events?: { name: string; attributes?: Record<string, unknown> }[];
    links?: { attributes?: Record<string, unknown> }[];
    status?: { message?: string };
  };

  mutable.name = redactText(mutable.name);
  redactAttributes(mutable.attributes);
  for (const event of mutable.events ?? []) {
    event.name = redactText(event.name);
    redactAttributes(event.attributes);
  }
  for (const link of mutable.links ?? []) {
    redactAttributes(link.attributes);
  }
  if (mutable.status?.message) {
    mutable.status.message = redactText(mutable.status.message);
  }
}

/**
 * Wraps the real exporter so every span is scrubbed on its way out. It is the
 * last step before the network, so no instrumentation can bypass it.
 */
export class RedactingSpanExporter implements SpanExporterLike {
  constructor(private readonly inner: SpanExporterLike) {}

  export(
    spans: Parameters<SpanExporterLike['export']>[0],
    resultCallback: Parameters<SpanExporterLike['export']>[1],
  ): void {
    for (const span of spans) redactSpan(span);
    this.inner.export(spans, resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush ? this.inner.forceFlush() : Promise.resolve();
  }
}

/** Upper bound on flushing spans at exit, so a hung exporter cannot block it. */
export const SHUTDOWN_TIMEOUT_MS = 5000;

/** Upper bound on closing the application (HTTP server, Kafka, Prisma). */
export const APP_CLOSE_TIMEOUT_MS = 10000;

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

export type ShutdownHook = () => Promise<unknown> | unknown;

const shutdownHooks: ShutdownHook[] = [];

/**
 * Registers work to finish before spans are flushed and the process exits,
 * typically `() => app.close()` so Nest runs its onModuleDestroy hooks
 * (Prisma, Kafka) first. Call it from main.ts once the app exists.
 */
export function onShutdown(hook: ShutdownHook): void {
  shutdownHooks.push(hook);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type ShutdownSignal = (typeof SIGNALS)[number];

/**
 * Handles SIGTERM and SIGINT in this order:
 *  1. run the registered hooks (close the Nest app), bounded by
 *     APP_CLOSE_TIMEOUT_MS;
 *  2. flush buffered spans, bounded by SHUTDOWN_TIMEOUT_MS, so a collector
 *     that is down cannot block the exit;
 *  3. exit with 128 plus the signal number (143 for SIGTERM, 130 for SIGINT),
 *     the convention for a process ended by a signal, or 1 when closing the
 *     app failed or timed out. A failed span flush never changes the code.
 *
 * `sdk` is undefined when tracing is off; the hooks still run.
 */
export function registerShutdown(
  sdk: { shutdown(): Promise<void> } | undefined,
  proc: {
    once(signal: ShutdownSignal, listener: () => void): unknown;
    exit(code?: number): unknown;
  } = process,
  timeoutMs: number = SHUTDOWN_TIMEOUT_MS,
  hooks: ShutdownHook[] = shutdownHooks,
  appCloseTimeoutMs: number = APP_CLOSE_TIMEOUT_MS,
): void {
  let shuttingDown = false;

  const handle = async (signal: ShutdownSignal) => {
    if (shuttingDown) return;
    shuttingDown = true;

    let code: number = 128 + osConstants.signals[signal];

    try {
      await withTimeout(
        (async () => {
          for (const hook of hooks) await hook();
        })(),
        appCloseTimeoutMs,
      );
    } catch (err) {
      console.error('Application shutdown failed', err);
      code = 1;
    }

    if (sdk) {
      try {
        await withTimeout(sdk.shutdown(), timeoutMs);
      } catch (err) {
        console.error('OpenTelemetry shutdown failed', err);
      }
    }

    proc.exit(code);
  };

  for (const signal of SIGNALS) {
    proc.once(signal, () => void handle(signal));
  }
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
    traceExporter: overrides.spanProcessors
      ? undefined
      : new RedactingSpanExporter(new OTLPTraceExporter()),
    instrumentations: [createInstrumentations()],
    ...overrides,
  });
  sdk.start();

  return sdk;
}
