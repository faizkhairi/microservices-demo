import { spawn } from 'child_process';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { startTracing } from './tracing';

// On Express 4 the `*path` route only matches URLs ending in "path" (fixed in
// a separate branch); this URL matches the route both before and after that fix.
const TASKS_URL = '/api/tasks/lookup-path';
const INBOUND_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const INBOUND_SPAN_ID = 'b7ad6b7169203331';
const SECRET = 'jwt-secret-value-123';

// OTLP/JSON span kinds
const KIND_SERVER = 2;
const KIND_CLIENT = 3;

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: number;
  name: string;
  attributes?: { key: string; value: { stringValue?: string } }[];
}

const attr = (span: OtlpSpan, key: string) =>
  span.attributes?.find((a) => a.key === key)?.value.stringValue;

// With the full auto-instrumentation set, express and nestjs-core spans sit
// between the server span and the outgoing client span.
const isDescendant = (spans: OtlpSpan[], span: OtlpSpan, ancestor: OtlpSpan): boolean => {
  let parentId = span.parentSpanId;
  while (parentId) {
    if (parentId === ancestor.spanId) return true;
    parentId = spans.find((s) => s.spanId === parentId)?.parentSpanId;
  }
  return false;
};

describe('startTracing', () => {
  it('is a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset', () => {
    expect(startTracing({}, {})).toBeUndefined();
  });

  it('is a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is empty', () => {
    expect(startTracing({}, { OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBeUndefined();
  });
});

describe('Trace context through a proxied request', () => {
  let collector: http.Server;
  let downstream: http.Server;
  const exported: OtlpSpan[] = [];
  const exportedResources: unknown[] = [];
  const downstreamHeaders: http.IncomingHttpHeaders[] = [];
  let fixtureStdout = '';
  let fixtureExitCode: number | null = null;

  const listen = (server: http.Server) =>
    new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
    );

  beforeAll(async () => {
    // Fake OTLP collector: records every span the gateway exports.
    collector = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (!String(req.headers['content-type']).includes('json') || req.url !== '/v1/traces') {
          return res.end('{}');
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        for (const rs of payload.resourceSpans ?? []) {
          exportedResources.push(rs.resource);
          for (const ss of rs.scopeSpans ?? []) exported.push(...ss.spans);
        }
        res.end('{}');
      });
    });
    // Fake downstream service: records the headers it receives.
    downstream = http.createServer((req, res) => {
      downstreamHeaders.push(req.headers);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    const [collectorPort, downstreamPort] = await Promise.all([listen(collector), listen(downstream)]);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '-r',
          'ts-node/register',
          path.join(__dirname, 'tracing.fixture.ts'),
          // Lands in the resource's process.command_args, which must be scrubbed.
          `--token=${SECRET}`,
        ],
        {
          cwd: path.join(__dirname, '..'),
          env: {
            ...process.env,
            OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collectorPort}`,
            OTEL_SERVICE_NAME: 'gateway-test',
            TASK_SERVICE_URL: `http://127.0.0.1:${downstreamPort}`,
            FIXTURE_PATH: TASKS_URL,
            FIXTURE_SECRET: SECRET,
            FIXTURE_TRACEPARENT: `00-${INBOUND_TRACE_ID}-${INBOUND_SPAN_ID}-01`,
          },
          stdio: 'pipe',
        },
      );
      let stderr = '';
      child.stdout.on('data', (d) => (fixtureStdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      // The fixture ends with a SIGTERM, so a clean run exits 143 (128 + 15).
      child.on('exit', (code) => {
        fixtureExitCode = code;
        return code === 143 ? resolve() : reject(new Error(`fixture exited ${code}: ${stderr}`));
      });
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([
      new Promise((resolve) => collector.close(resolve)),
      new Promise((resolve) => downstream.close(resolve)),
    ]);
  });

  it('exports a server span and a client span that share one trace', () => {
    expect(downstreamHeaders).toHaveLength(3);

    // First request: no inbound trace header, so a new trace starts.
    const firstTraceId = String(downstreamHeaders[0].traceparent).split('-')[1];
    const firstTrace = exported.filter((s) => s.traceId === firstTraceId);
    const server = firstTrace.find((s) => s.kind === KIND_SERVER);
    const client = firstTrace.find((s) => s.kind === KIND_CLIENT);

    expect(firstTraceId).not.toBe(INBOUND_TRACE_ID);
    expect(server).toBeDefined();
    expect(client).toBeDefined();
    expect(isDescendant(firstTrace, client!, server!)).toBe(true);
  });

  it('forwards a traceparent that points at the gateway client span', () => {
    const [, traceId, spanId, flags] = String(downstreamHeaders[0].traceparent).split('-');
    const client = exported.find((s) => s.traceId === traceId && s.kind === KIND_CLIENT);

    expect(flags).toBe('01');
    expect(client?.spanId).toBe(spanId);
  });

  it('continues a trace started by the caller', () => {
    const [, traceId, spanId] = String(downstreamHeaders[1].traceparent).split('-');
    const server = exported.find(
      (s) => s.traceId === INBOUND_TRACE_ID && s.kind === KIND_SERVER,
    );

    expect(traceId).toBe(INBOUND_TRACE_ID);
    expect(server?.parentSpanId).toBe(INBOUND_SPAN_ID);
    // The caller's span id is replaced by the gateway's client span.
    expect(spanId).not.toBe(INBOUND_SPAN_ID);
  });

  it('closes the Nest app on a signal and exits 128 + signal number', () => {
    expect(fixtureStdout).toContain('MODULE_DESTROYED');
    expect(fixtureExitCode).toBe(143);
  });

  it('scrubs secrets from the command line in the exported resource', () => {
    const resources = JSON.stringify(exportedResources);

    // Positive check first: the resource was exported and carries the arguments.
    expect(resources).toContain('process.command_args');
    expect(resources).toContain('tracing.fixture.ts');
    expect(resources).toContain('REDACTED');
    expect(resources).not.toContain(SECRET);
  });

  it('redacts the token query parameter on server and client spans', () => {
    const traceId = String(downstreamHeaders[2].traceparent).split('-')[1];
    const spans = exported.filter((s) => s.traceId === traceId);
    const server = spans.find((s) => s.kind === KIND_SERVER);
    const client = spans.find((s) => s.kind === KIND_CLIENT);

    // Positive checks first: the spans exist and still carry the other params.
    expect(attr(server!, 'url.query')).toBe('token=REDACTED&keep=REDACTED');
    expect(attr(client!, 'url.full')).toContain('token=REDACTED&keep=REDACTED');
    // Nothing exported for this trace contains the secret, in any attribute,
    // span name or event. This runs with the full auto-instrumentation set, so
    // it also covers the nestjs-core request span that copies the raw URL.
    expect(JSON.stringify(spans)).not.toContain(SECRET);
    // And not anywhere else the collector received it.
    expect(JSON.stringify(exported)).not.toContain(SECRET);
  });
});
