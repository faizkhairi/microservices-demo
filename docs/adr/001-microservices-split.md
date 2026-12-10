# 001. Split the system into services with a database each

Status: Accepted
Date: 2026-12-09

## Context

The system manages users, tasks, notifications and search. The repository is a
reference implementation meant to show how services are separated, how they
communicate and how they are operated, so the boundaries matter more than the
size of the domain. A single application would be enough to serve this
feature set.

## Decision

Run one deployable per bounded area: `api-gateway`, `auth-service`,
`user-service`, `task-service`, `notification-service`, `search-service` and
`queue-worker`. Each service has its own `package.json`, its own Dockerfile
and its own tests. Services that persist relational data (auth, user, task,
notification) own a separate PostgreSQL database; search owns an Elasticsearch
index. No service reads another service's database. Clients talk to the gateway,
which proxies the auth, user, task and notification APIs, with two exceptions.
The WebSocket client in `examples/websocket-client.html` connects to the
notification service on port 4004 directly, because the gateway proxies HTTP
only. The search service (port 4005) is also reached directly. `GET /search` requires a
user access token and searches only that user's tasks (a `userId` query
parameter is rejected), and every published port is bound to `127.0.0.1`.

## Consequences

- A service can be built, tested, deployed and scaled on its own.
- There are no cross-service joins or transactions. Data that spans services
  is kept consistent through events, and is eventually consistent (see
  [005](./005-outbox-over-saga.md)).
- Every service repeats some setup (validation pipes, Prisma wiring, tracing
  bootstrap). Shared code would need a shared package, which this repository
  does not have.
- Local development needs many containers. `docker-compose.yml` starts all of
  them, which takes noticeably more memory than a single application would.
- Failures cross network boundaries, so the gateway needs timeouts and a
  circuit breaker per downstream service.

## Alternatives

- **Modular monolith.** One deployable with enforced module boundaries. Far
  cheaper to run and the better default for a team this size, but it would not
  demonstrate service-to-service communication, independent deployment or
  per-service data ownership.
- **Shared database, separate services.** Simpler queries, but the services
  would be coupled through the schema and could not change it independently.
