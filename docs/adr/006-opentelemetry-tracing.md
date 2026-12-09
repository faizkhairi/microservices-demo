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
auto-instrumentations can patch HTTP, Express, Prisma's driver and Kafka
clients before they are loaded. W3C `traceparent` headers carry context over
HTTP. For BullMQ, the producer stores the trace context in the job data and
the worker starts a consumer span from it, so a task change and the job it
caused appear in one trace.

Prometheus stays responsible for metrics. The gateway exposes request count
and duration metrics for the dashboards; traces are not used for alerting.

## Consequences

- One trace shows the whole path of a request, including the asynchronous
  hop through the queue.
- There is no cost when the endpoint is unset, and a small per-request cost
  when it is set.
- Seven services depend on the same SDK packages. The versions have to be
  kept compatible with the Node runtime the images use, and upgraded together.
- Auto-instrumentation relies on module patching. It does not run inside
  Jest's module registry, so the start-up behaviour is tested in a child
  process against a fake collector, not in-process.
- The Kafka hop is not linked by the queue mechanism above. Linking events
  into the same trace would need the trace context in the event headers,
  which this decision does not cover.

## Alternatives

- **Vendor agent.** Quicker to start, but ties the services to one product
  and its licence.
- **Hand-rolled correlation IDs in logs.** No new dependencies, but there is
  no timing, no parent-child structure and no UI.
- **Service mesh tracing.** Captures network hops without code changes, but
  cannot see inside a service or follow context through a queue.
