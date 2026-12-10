# 006. Trace requests with OpenTelemetry

Status: Accepted
Date: 2026-12-09

## Context

A single request crosses the gateway, one or more services, a database and,
for task changes, a queue and a Kafka topic. Logs from one service do not show
where time was spent or which downstream call failed. Metrics show rates and
latency per service but not the path of one request.

## Decision

Instrument every service with the OpenTelemetry Node SDK and export traces
over OTLP/HTTP to a collector or compatible backend (Jaeger in the compose
file). Tracing is configured only through the standard environment variables:

- When `OTEL_EXPORTER_OTLP_ENDPOINT` is not set, tracing does nothing and
  adds no exporter, so tests and local runs are unaffected.
- `OTEL_SERVICE_NAME` names the service in the trace.

Tracing starts from a module that is imported first in `main.ts`, so the
auto-instrumentations can patch HTTP, Express and the Kafka client before
they are loaded. W3C `traceparent` headers carry context over HTTP, and the
kafkajs instrumentation carries it in Kafka message headers.

The task service publishes through an outbox (see
[005](./005-outbox-over-saga.md)), so the request that wrote a task has ended
by the time the relay publishes. The trace context is therefore captured when
the outbox row is written and restored by the relay before it publishes. The
HTTP request, the Kafka event and the BullMQ job then share one trace. For
BullMQ, the context also travels in the job data and the worker starts a
consumer span from it.

The outbox row and the BullMQ job data carry only `traceparent` and
`tracestate`. Baggage is dropped there, because those carriers end up in
database rows and Redis. Nothing in the services sets baggage. The Jaeger UI in
the compose file binds to `127.0.0.1:16686`, not to every interface, and the
OTLP port (4318) is not published at all.

### Redaction

Spans can carry secrets: a query string, a header, a SQL statement, an
exception message. Every service therefore wraps its OTLP exporter in a
`RedactingSpanExporter` (the same `src/tracing.ts` in each service), so spans
are cleaned in the process, before they are exported, and no instrumentation
can bypass it. A span whose redaction throws is blanked, and dropped only if
it cannot even be blanked.

The approach is structural first, by pattern second:

- **By structure (exact for what it covers).** Every query value in a URL
  attribute is replaced, whatever its name, except short paging and sort
  values. Header attributes are replaced unless the header is on a short
  allowlist (`content-type`, `user-agent`, `traceparent` and similar). Any
  attribute whose key ends in a credential word (`password`, `token`,
  `secret`, `authorization`, `cookie` and others) is replaced whole. String and
  numeric literals in `db.statement` and `db.query.text` become `?`. Command
  arguments are replaced after the script name.
- **By pattern (best effort).** Free text (span and event names, exception
  messages and stack traces, other string attributes, capped at 32 KB) goes
  through a scrubber that finds URLs, `Bearer` and `Basic` values, JWTs, common
  secret shapes and `name=value` pairs for credential names. A pattern cannot
  know what a secret looks like, so it misses some.

What it does not cover: path segments are kept, so a token in a URL path
(`/reset/<token>/confirm`) is exported. So are secrets in prose or under a
weak name (`pw=x`), in a non-SQL command such as a Redis key, and inside an
attribute value that is an object. The full table of rules and the complete list
of limits are in the Tracing section of
[ARCHITECTURE.md](../../ARCHITECTURE.md), and a spec keeps the list in the
code and in that document equal. Keep secrets out of paths, span names and
error messages at the source.

Prometheus stays responsible for metrics. The gateway exposes request count
and duration metrics for the dashboards; traces are not used for alerting.

## Consequences

- One trace shows the whole path of a request, including the asynchronous
  hop through the queue.
- Redaction is a safety net with stated limits, not a guarantee. It also costs
  CPU on every exported span, and the code that does it is large (over 1300
  lines in each copy of `tracing.ts`, which has to be kept identical across the
  seven services).
- There is no cost when the endpoint is unset, and a small per-request cost
  when it is set.
- Prisma queries are not traced. Prisma 5 runs its own query engine, so the
  driver patching above does not see its queries, and `@prisma/instrumentation`
  is not installed. Database time shows up inside the span of the service call,
  not as its own span, until that package is added.
- Seven services depend on the same SDK packages. The versions have to be
  kept compatible with the Node runtime the images use (Node 20), and upgraded
  together.
- Auto-instrumentation relies on module patching. It does not run inside
  Jest's module registry, so the start-up behaviour is tested in a child
  process against a fake collector, not in-process. That test lives in
  api-gateway only; the other six services share the same `tracing.ts` and
  run the in-process redaction tests.
- The Kafka hop is linked only because the relay restores the captured
  context. A producer that publishes outside the relay would start a new
  trace unless it does the same.
- Shutdown order matters: on SIGTERM or SIGINT the app closes first, then
  buffered spans are flushed (bounded to 5 s, so a collector that is down
  cannot block the exit).

## Alternatives

- **Vendor agent.** Quicker to start, but ties the services to one product
  and its licence.
- **Hand-rolled correlation IDs in logs.** No new dependencies, but there is
  no timing, no parent-child structure and no UI.
- **Service mesh tracing.** Captures network hops without code changes, but
  cannot see inside a service or follow context through a queue.
