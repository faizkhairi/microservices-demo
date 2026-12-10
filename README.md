# Microservices Demo

![CI](https://github.com/faizkhairi/microservices-demo/actions/workflows/ci.yml/badge.svg)

**Reference implementation of microservices patterns** demonstrating enterprise architecture concepts with **NestJS**.

Built by [Faiz Khairi](https://github.com/faizkhairi) to showcase scalable system design, message-driven architecture, and modern DevOps practices.

---

## 🏗️ Architecture

**7-Service Microservices Platform:**

```
Client (browser or any HTTP client)
       │                                       │
       ↓                                       ↓ direct, not via the gateway
API Gateway (NestJS): Routing, Circuit Breaker    Search Service :4005
       │ /api/auth, /api/users,                   (Kafka consumer, GET /search)
       │ /api/tasks, /api/notifications
    ┌──┴──┬──────┬──────────────┐
    ↓     ↓      ↓              ↓
  Auth  User   Task      Notification ◄── HTTP ── Queue Worker
  :4001 :4002  :4003        :4004                 (Background)
    ↓     ↓      ↓                                      ↑
  Auth  User   Task ──── BullMQ jobs via Redis ─────────┘
   DB    DB     DB

Kafka event bus (task.created / updated / deleted): Task publishes;
Search consumes all three, Notification consumes updated and deleted.
```

### Services

| Service | Port | Responsibility |
|---------|------|----------------|
| **API Gateway** | 4000 | Entry point, request proxying, per-service circuit breaker |
| **Auth Service** | 4001 | JWT authentication, refresh tokens, bcrypt password hashing |
| **User Service** | 4002 | User profiles with Redis cache-aside (60s TTL) |
| **Task Service** | 4003 | Task CRUD + BullMQ queue + Kafka event publishing |
| **Notification Service** | 4004 | Email + in-app notifications, Kafka consumer, **WebSocket push** (Socket.IO) |
| **Search Service** | 4005 | Elasticsearch full-text search (Kafka consumer), reached directly, not via the gateway |
| **Queue Worker** | n/a | BullMQ background job processor |

Every published port is bound to `127.0.0.1`. `GET /search` requires a user access token (`Authorization: Bearer`) and returns only that user's tasks: the user comes from the token, and a `userId` query parameter is rejected with 400. The Search Service is still reached directly, not through the gateway, so keep it on loopback.

### Infrastructure

| Component | Purpose |
|-----------|---------|
| **4x PostgreSQL 16** | One database per service (microservices pattern) |
| **Redis 7** | BullMQ job queue + cache-aside reads |
| **Kafka + Zookeeper** | Event streaming bus (`task.created`, `task.updated` and `task.deleted` topics) |
| **Elasticsearch 8** | Full-text search index, synced via Kafka |
| **Prometheus + Grafana** | Metrics scraping and dashboards |
| **Jaeger** | Trace backend and UI (OpenTelemetry, OTLP over HTTP) |
| **Mailpit** | Email testing in development |
| **Docker Compose** | Orchestrating 19 containers |
| **Kubernetes manifests** | Production deployment (`k8s/` + Helm chart) |

---

## 🚀 Quick Start

### Prerequisites

- [Docker](https://www.docker.com/get-started) 20.10+
- [Docker Compose](https://docs.docker.com/compose/install/) 2.0+
- [Node.js](https://nodejs.org/) 24 (see `.nvmrc`, for local development)
- [pnpm](https://pnpm.io/) 8+ (optional)

### Run the Full Stack

```bash
# Clone the repository
git clone https://github.com/faizkhairi/microservices-demo.git
cd microservices-demo

# Copy environment variables
cp .env.example .env

# Set JWT_SECRET, SERVICE_JWT_SECRET, POSTGRES_PASSWORD and GRAFANA_ADMIN_PASSWORD
# in .env. All four are required and ship empty, so compose fails until you fill
# them in. Both JWT secrets need 32+ characters and must be different values:
# JWT_SECRET signs user tokens, SERVICE_JWT_SECRET only signs and verifies the
# worker-to-notification token. Generate values, then paste each after its name=
openssl rand -base64 48   # for JWT_SECRET
openssl rand -base64 48   # for SERVICE_JWT_SECRET (run again, do not reuse)
openssl rand -hex 24      # for POSTGRES_PASSWORD (URL-safe) and GRAFANA_ADMIN_PASSWORD
# The start-up check only catches obvious placeholders and repeated patterns,
# so always use generated values, never ones you typed.

# Start all services with Docker Compose
docker compose up --build

# Services will be available at:
# - API Gateway: http://localhost:4000
# - Mailpit UI: http://localhost:8025 (email testing)
# - Jaeger UI: http://localhost:16686 (traces)
# - Prometheus: http://localhost:9090
# - Grafana: http://localhost:3001 (password from GRAFANA_ADMIN_PASSWORD)
```

**First-time setup:** Docker will build all 7 services + databases. This takes ~5-10 minutes.

---

## 📦 Tech Stack

### Backend
- **NestJS**: Enterprise Node.js framework
- **Prisma ORM**: Type-safe database client
- **PostgreSQL 16**: Relational database, one instance per service
- **Passport + JWT**: Authentication strategy
- **BullMQ + Redis**: Job queue for async processing
- **Kafka (KafkaJS)**: Event streaming bus between services
- **Elasticsearch**: Full-text search indexing
- **opossum**: Circuit breaker for downstream call resilience
- **Nodemailer**: SMTP email sending

### DevOps & Observability
- **Docker**: Containerization
- **Docker Compose**: Multi-container orchestration (19 containers)
- **Kubernetes + Helm**: Production deployment manifests and chart
- **Prometheus + Grafana**: Metrics scraping and dashboards
- **OpenTelemetry + Jaeger**: Distributed tracing with span redaction
- **GitHub Actions**: CI/CD pipeline
- **Mailpit**: Email testing (catches all emails in dev)

---

## 🛠️ Development

### Run Services Individually

Each service can be run independently for development:

```bash
# Auth Service
cd services/auth-service
npm install
npm run dev  # Runs on port 4001

# User Service
cd services/user-service
npm install
npm run dev  # Runs on port 4002

```

### Database Migrations

**Docker Compose:** migrations run automatically on container start (`prisma migrate deploy` in each service Dockerfile). A fresh `docker compose up --build` applies all schemas with no manual steps.

For **local development** (services run on host, databases in Docker):

```bash
# Use the POSTGRES_PASSWORD value from your .env (databases listen on 127.0.0.1 only)
export POSTGRES_PASSWORD=<value from .env>

# Auth Service
cd services/auth-service && npm install
DATABASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@localhost:5432/auth_db" npx prisma migrate dev

# User Service
cd services/user-service && npm install
DATABASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@localhost:5433/user_db" npx prisma migrate dev

# Task Service
cd services/task-service && npm install
DATABASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@localhost:5434/task_db" npx prisma migrate dev

# Notification Service
cd services/notification-service && npm install
DATABASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@localhost:5435/notification_db" npx prisma migrate dev
```

---

## 🧪 Testing

```bash
# Each service is its own npm package; there is no root package.json.
# Run the tests of every service:
for s in api-gateway auth-service user-service task-service \
         notification-service search-service queue-worker; do
  (cd services/$s && npm install && npm test) || break
done

# Run tests for a specific service
cd services/auth-service
npm test

```

---

## 📖 Documentation

- [Architecture Design](./ARCHITECTURE.md): Detailed system design
- [Architecture Decision Records](./docs/adr/README.md): why the system is built this way
- [API Gateway](./services/api-gateway): Routing, circuit breaker
- [Auth Service](./services/auth-service): JWT authentication
- [User Service](./services/user-service): Profile management + Redis cache
- [Task Service](./services/task-service): Task CRUD + BullMQ + Kafka events
- [Notification Service](./services/notification-service): Email + in-app + Kafka consumer
- [Search Service](./services/search-service): Elasticsearch full-text search
- [Queue Worker](./services/queue-worker): Background jobs

---

## 🔑 Key Features

### Microservices Architecture
- ✅ **Database per service**: Each service owns its data (no shared DB)
- ✅ **API Gateway pattern**: Centralized routing and circuit breaking
- ✅ **Service decomposition**: Clear domain boundaries (auth, users, tasks, notifications, search)

### Message-Driven Architecture
- ✅ **BullMQ + Redis**: Async job processing; jobs retry with backoff (8 attempts, 2 s exponential base with jitter, about 2 to 4 minutes of backoff, about 3 on average, plus up to 10 s per attempt), and a 4xx other than 408 and 429, or a non-HTTP error, fails at once. The send route dedupes by event id (`{ id, deduped: true }` for a repeat, 409 if the id belongs to another user), so a retried call pushes at most once. Deploy notification-service before queue-worker: the old route rejects `eventId` with 400, which the worker treats as terminal. There is no separate dead-letter queue: a job that fails for good stays in BullMQ's failed set, which is unbounded on purpose because replay needs it. The worker is the only sender of the create and complete notifications, so a job that fails for good sends nothing until it is replayed, and a job lost in Redis after the relay marked its row sent is not sent at all (see ADR 002)
- ✅ **Kafka event bus**: `task.created`, `task.updated` and `task.deleted` topics: Search consumes all three, Notification consumes `task.updated` and `task.deleted`, each in its own consumer group. Each task change notifies the user once: the queue worker sends the create and completion notifications, and the Kafka consumer sends the edit and delete ones (it skips an update that completed the task). A PATCH that edits and completes in one call gives one notification ("Congratulations"); two concurrent completes give the winner's "Congratulations" plus the loser's "updated to COMPLETED"
- ✅ **Transactional outbox**: Task Service writes each change and its events in one database transaction. A relay publishes them to Kafka and BullMQ at least once, retrying with backoff and dead-lettering after repeated failures. Consumers drop repeats (see ADR 005 and "Outbox operations" below)
- ✅ **Real-time notifications**: Socket.IO WebSocket gateway pushes in-app alerts for each task change
- ✅ **Decoupled services**: Task Service publishes events through the outbox; it never calls Notification or Search directly

### Search & Caching
- ✅ **Elasticsearch full-text search**: Search Service indexes tasks via Kafka consumer, exposes `GET /search?q=` (bearer access token required, scoped to the token's user) on port 4005 directly (not routed through the gateway)
- ✅ **Redis cache-aside**: User profile reads (60s TTL) and task list reads (30s TTL), invalidated on write

### Resilience
- ✅ **Circuit breaker (opossum)**: API Gateway trips a per-service circuit when a service is unreachable, times out or answers 502/503/504 (more than half of the calls failing once 10 have been seen); other statuses, 500 included, pass through and do not count. Exposes `GET /health/circuit`
- ✅ **Health checks**: The gateway answers `/health`, and each service answers `/<prefix>/health` (`/auth/health`, `/users/health`, `/tasks/health`, `/notifications/health`, `/search/health`) without a token. The queue worker serves no routes

### Security
- ✅ **JWT authentication**: Stateless auth with 15-minute access tokens, HS256 only
- ✅ **Refresh tokens**: 7-day expiration for secure re-authentication
- ✅ **Refresh rotation with reuse detection**: Each refresh token works once, and tokens rotate in families (one per login). Presenting a token that was already rotated revokes its whole family and answers 401, so a thief and the owner are both signed out. The same user's other devices are not affected. Logout also revokes the family, and rotation and revocation are serialised per family. Tokens are stored as SHA-256 hashes. Clients must refresh with a single request in flight, because two concurrent refreshes of one token, or a retry after a lost response, count as reuse
- ✅ **Bcrypt password hashing**: Industry-standard (salt rounds: 10)
- ✅ **Ownership checks**: Tasks and notifications are scoped to their owner, and a profile can only be updated or deleted by its owner. Any signed-in user can read any profile (`GET /users`, `GET /users/:id`)
- ✅ **Secret scanning**: CI runs a gitleaks scan of the full git history on every push to main, every pull request and once a week, using the rules in `.gitleaks.toml`

### Observability
- ✅ **Prometheus metrics**: `/metrics` endpoint on API Gateway in Prometheus format (request rate, latency histograms); Prometheus scrapes only that service
  - `/metrics` is open by default so the bundled Prometheus can scrape it. To require
    `Authorization: Bearer <token>` (401 otherwise) and keep Prometheus scraping, do all three steps
    (the compose file and `prometheus.yml` ship the needed lines commented out):
    1. Set `METRICS_TOKEN=<secret>` in `.env`. Compose passes it to the gateway.
    2. Write the same value to a file Prometheus can read, before starting the stack (compose would
       create a directory if the file is missing). The file is git-ignored:
       ```bash
       printf '%s' '<secret>' > prometheus/metrics_token
       ```
    3. Uncomment the `metrics_token` volume line under `prometheus` in `docker-compose.yml`, and the
       `authorization` block under the `api-gateway` job in `prometheus/prometheus.yml`.

    Then recreate the `api-gateway` and `prometheus` containers. `curl localhost:4000/metrics` now
    returns 401, and the Prometheus target `api-gateway` stays up.
- ✅ **Grafana dashboards**: Auto-provisioned datasource + dashboard on container start
- ✅ **Distributed tracing**: OpenTelemetry spans to Jaeger (UI on port 16686), off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set; sensitive values are redacted before export, with documented limits (see ARCHITECTURE.md, Tracing and [ADR 006](./docs/adr/006-opentelemetry-tracing.md))
- ✅ **Service-scoped logging**: NestJS `Logger` or console output to stdout; no structured logging library

### Outbox operations
- A task event that cannot be published after the retry schedule is dead-lettered (`failedAt` set) and kept
  for inspection. The runtime image has `dist/` only, so replay runs the compiled script, in the container:
  ```bash
  node dist/outbox/outbox-replay.js <row id>        # one row
  node dist/outbox/outbox-replay.js --all           # every dead-lettered row
  node dist/outbox/outbox-replay.js --help
  ```
  From a source checkout use `npm run outbox:replay -- <row id>` (after `npm run build`) or
  `npm run outbox:replay:dev -- <row id>` (ts-node).
- **Ordering guard.** Once a row is dead-lettered, later events of the same task are published. Replaying the
  dead row would deliver it after them, and consumers are idempotent but not order-safe (the search index
  would re-index a deleted task). So replay **refuses** a row when a later row for the same task and channel
  was already sent, prints why, and exits 1. The relay holds a row lock while it publishes and marks the row
  sent only at commit, so a plain "was a later row sent?" query cannot see a later row that is in flight.
  The check therefore runs in one READ COMMITTED transaction: it first locks the task's later rows
  (`FOR UPDATE`, no `SKIP LOCKED`), which waits for an in-flight relay to commit, and then runs the
  conditional `UPDATE` as a new statement with a fresh snapshot. A row that is not re-queued is reported
  as refused; it stays dead-lettered unless someone else already changed it. Sent rows are purged after `OUTBOX_RETENTION_HOURS` (168 by
  default), so a KAFKA row created before that window is refused too, because its later events may already be
  gone and the check could not see them; `--force` replays it. `--all` replays the safe rows and lists the refused ones. Add
  `--force` to replay a refused row anyway. BULLMQ rows skip the check: notification jobs are independent, so
  late delivery is harmless. A replayed row whose job was already enqueued is ignored by BullMQ through the
  job id, but only while BullMQ still holds that job. No `removeOnComplete` or `removeOnFail` is set today;
  setting one would let a replay enqueue a duplicate.
  Residual: the replay SQL (the `FOR UPDATE` lock read and the conditional `UPDATE`) has not run against a
  real PostgreSQL, because there is no Docker in this environment. Its unit tests use a mocked `$transaction`,
  `$queryRaw` and `$executeRaw`, and check the statement text by substring and the call order. They prove the
  shape (lock first, then update, in one READ COMMITTED transaction), not the locking behaviour itself.
  Replaying one row by id is refused when an earlier dead-lettered KAFKA row of the same task is not part of
  the run, because sending the later row first would leave the earlier one out of order. The refusal names the
  earlier row: replay it first, include it with `--all`, or use `--force`. `--all`, `--force` and BULLMQ rows
  skip this lookup. `--all` replays the rows that were dead-lettered when it read them: a row that is
  dead-lettered while the run is going is left for the next run, not re-checked per row.
  Run the replay with the relay's environment: the retention refusal reads `OUTBOX_RETENTION_HOURS` and the
  transaction timeout is derived from `OUTBOX_PUBLISH_TIMEOUT_MS` (the relay's lock hold plus a margin, so a
  raised publish timeout is covered). Those are the only two variables read; another bad `OUTBOX_*` value does
  not stop it. `--skip-retention` turns off the retention refusal alone and keeps the ordering check, for a
  shell that cannot carry the relay's retention value when you know the later events were not purged.
  `--force` skips both checks and reads neither variable (a forced run takes no row lock).
  A row that fails (a timeout, a lost connection) does not end an `--all` run: the rows of other tasks are
  still replayed and the BULLMQ and `--force` update still runs. Later KAFKA rows of the same task are
  skipped and listed after a row that failed or was refused (for age or by the ordering guard), because
  sending them first would leave the earlier row out of order. A failed row may be unchanged (a connection
  lost at commit leaves its state unknown), so check its state before re-running. A row that is refused only because it is no longer dead-lettered (someone else already re-queued, sent or
  deleted it) does not hold back the task's later rows. A row whose update changed nothing but which is still
  dead-lettered, with the later event that blocked it no longer found (purged or deleted meanwhile), does
  hold them back: check it, then re-run or use `--force`. BULLMQ and `--force` rows
  are updated in one batch that reports a count only. When it changes fewer rows than it was given, a warning
  gives the count and the ids tried: the ids are the rows tried and the outcome per row is unknown. A row that
  someone else re-queued or deleted at the same time gives the same warning, and the exit code is 1. The exit
  code is also 1 when any row was refused or failed.
  Residual: a later row inserted after the lock read, and claimed by the relay before the `UPDATE` runs, is
  invisible to both statements, so the dead row can still be re-queued and delivered after it. The window is
  the gap between the two statements; closing it would need a lock that also blocks the relay's claim for
  the task, which the CLI does not take.
  Known limit of the relay, not changed here: only rows that are still pending (not sent, not dead-lettered)
  hold back a task's later rows. A dead row that is re-queued and dies again no longer holds back the later
  rows of its task that were already re-queued, so they can be published ahead of it. `--all` does not help
  here: it re-queues the later rows too. Fix the cause first, then replay the task's earliest dead row alone
  and wait for it to be sent before replaying the next one.

- **Producer ordering.** The Kafka producer is idempotent with one request in flight and 5 retries
  (acks=all is forced). That orders sends that are in flight or queued on one producer, and makes a retry
  of one batch safe. It does not order a send the relay gave up on against later events once that send has
  failed and is waiting to retry: its retry takes a later sequence number and can land after later events
  of the task, within about ten seconds. A producer on another replica is not ordered against it at all.
  This gap is closed on the consumer side. Every task event carries the outbox row `seq` (a JSON number,
  exact up to 2^53-1; a larger value fails the publish rather than being rounded), and search-service
  indexes and deletes with Elasticsearch external versioning (`version = seq`). A late copy with a lower
  `seq` gets a 409 `version_conflict`, which the consumer logs at debug and treats as success. A delete
  leaves a tombstone for `index.gc_deletes` (60 s by default, left unchanged), which covers the retry
  window, so a late `task.created` cannot resurrect a deleted task. notification-service drops repeats by
  event id in its Kafka consumer and in its `/notifications/send` route (the worker sends `queue:<job id>`; a repeat answers `{ id, deduped: true }`).
  Residuals: a late copy more than 60 s after a delete is not caught; events without a `seq` (published
  before this change) are written unversioned, with a one-time warning; and the tombstone and 409
  behaviour is as documented by Elasticsearch but has not been run against a live cluster.
  Version conflicts are counted and reported in one warning at most every 60 s (the count since the previous
  warning, plus the latest task, seq and stored version); every conflict is also logged at debug. The count is
  reported with the next conflict after the interval, because there is no timer to flush it. The stored
  version in that warning is read from the conflict's reason text ("current version [N] is higher or
  equal ..."), which Elasticsearch does not expose as a field. It is best effort: when the text does not
  match, the warning says "stored version unknown", and nothing else depends on the parse.

- **Failed index and delete writes.** search-service has no skip or dead-letter handling, so a handler that
  throws makes kafkajs retry the same offset, and a message that can never succeed would stall its partition.
  A failed write is therefore classified. It is rethrown (retried) when a retry can help: 429, 5xx, 408,
  401 and 403; a missing index (404 `index_not_found_exception`) on an index write, and a closed index (400
  `index_closed_exception`) on an index write or a delete, which are cluster-state faults that clear once the
  index is created or opened (a delete that gets a 404, including a missing index, is a success); and a client error with no status that
  describes the connection or the server, matched by name (table below). Any other 4xx (400 mapping error, 413, a
  409 that is not a version conflict, a 404 of another type) and any other error with no status (a
  `TypeError`, or a client `SerializationError` or `ConfigurationError`, which are raised on our side and
  fail the same way every time) is logged at error with the task id, seq, and the status and error type or
  the error name and message, and dropped so the partition moves on. A dropped event is not recovered by
  this service: it stays in the Kafka log only. A 404 on delete and a version conflict are success.
  A Kafka message whose payload is not an object with the string fields the producer always sends is
  logged at error (with topic, partition and offset when available) and dropped, because a throw there
  would retry the same offset for ever.
  401 and 403 are retried on purpose: they mean a credentials or configuration fault that a fix clears, and
  dropping every event meanwhile would lose data. The cost is that the partition stalls until the fault is
  fixed. An operator sees it as the same error repeating in the search-service log and the consumer group
  lag growing on `task.*` topics, with no new documents indexed. This has not been run against a live Kafka.
  The same applies to `ProductNotSupportedError` and `DeserializationError`: they are retried because the
  cause is infrastructure, but if it is permanent (a proxy or the wrong server at the Elasticsearch URL, for
  example) the partition stalls exactly as it does for 401 and 403, until an operator fixes the URL or the
  proxy. The operator sees the same error repeating in the search-service log (kafkajs logs each failed attempt with the
  error name and message) and the consumer group lag growing on `task.*` topics, with no new documents indexed.

  Client errors with no status, by class name (read from `@elastic/transport` 8.x, `lib/errors.js`,
  `Transport.js` and `Serializer.js`):

  | Class | Raised when | Handling |
  |---|---|---|
  | `ConnectionError`, `TimeoutError`, `NoLivingConnectionsError` | no answer from any node | retried |
  | `RequestAbortedError` | a dropped socket, or a response over the client size limit (no abort signal is passed) | retried |
  | `ProductNotSupportedError` | a 2xx without the `x-elastic-product` header: a proxy or the wrong server at the URL | retried |
  | `DeserializationError` | the response body is not JSON (a proxy error page, a truncated reply) | retried |
  | `SerializationError` | our request body cannot be serialised (the event itself) | dropped, logged at error |
  | `ConfigurationError` | the client is used or configured wrongly, raised on our side | dropped, logged at error |
  | any other error with no status (for example `TypeError`) | a bug on our side | dropped, logged at error |

- **Rolling out `seq`.** Finish the rollout of task-service (every replica sending `seq`) before relying on
  the guarantee above. While an older replica still publishes events without `seq`, search-service writes
  them unversioned, and Elasticsearch then bumps the stored version of an externally versioned document by
  one. The next event of that task, whose `seq` is no higher than the bumped version, is rejected with a
  409 and swallowed as stale, so the index can miss that update until a later event with a higher `seq`
  arrives.
  Events already sitting in the topic without a `seq` take the same unversioned path.
- **Documents indexed before `seq`.** A task document written before this change has an internal
  version equal to its number of writes. `seq` values start above 1000000000, so every versioned event
  is above that version and the first one for an existing task is accepted, not swallowed as stale.

### DevOps
- ✅ **Docker Compose**: One-command local environment (19 containers)
- ✅ **Kubernetes manifests**: Deployments, Services, ConfigMap, Secret template, Ingress, HPA in `k8s/`
- ✅ **Helm chart**: Templated multi-service deploy in `helm/microservices-demo/`
- ✅ **CI/CD pipeline**: GitHub Actions builds all services

---

## 🌐 Deployment

### Local Development
```bash
docker compose up
```

### Staging/Production

**Option 1: Docker Compose on a single host**

The repository ships one compose file, `docker-compose.yml`, written for local
use: it publishes every port on `127.0.0.1` and has no production profile. A
single-host deployment would need its own compose file and secrets handling.

**Option 2: Kubernetes (EKS/GKE/AKS)**
```bash
# Dry-run validation (no cluster required; -R walks the subfolders)
kubectl apply --dry-run=client -R -f k8s/

# Deploy to a real cluster. JWT_SECRET (32 characters or more) is required:
# auth, user, task and notification services refuse to start without it.
# SERVICE_JWT_SECRET (also 32 or more, and different from JWT_SECRET) is
# required by queue-worker and notification-service.
# Copy k8s/secrets/app-secrets.yaml.example to k8s/secrets/app-secrets.yaml,
# set both secrets and the database URLs, and apply it before the deployments.
# Order: namespace first, then the Secret and ConfigMap the pods read, then the rest.
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/secrets/app-secrets.yaml
kubectl apply -f k8s/configmaps/
kubectl apply -R -f k8s/

# Or via Helm: secrets.jwtSecret, secrets.serviceJwtSecret and the four
# secrets.*DatabaseUrl values have no default, and rendering fails until they are set (keep them in a values file
# outside git, here secrets.values.yaml)
helm lint helm/microservices-demo/ -f secrets.values.yaml
helm install microservices-demo helm/microservices-demo/ -n microservices-demo --create-namespace \
  -f secrets.values.yaml

# Each service runs as a separate Deployment + Service (queue-worker has
# a Deployment only: it listens on no HTTP port)
# HPA autoscales api-gateway on CPU/memory (70%/80% thresholds)
# RDS for PostgreSQL, ElastiCache for Redis in production
```

---

## 📊 Data Flow Examples

### User Registration
```
1. Client submits the registration form
   ↓
2. POST /api/auth/register → API Gateway
   ↓
3. API Gateway → Auth Service
   ↓
4. Auth Service creates user in auth_db
   ↓
5. Returns success → client redirects to login
```

### Create Task (with async notification)
```
1. Client creates a task
   ↓
2. POST /api/tasks → API Gateway (forwards the Authorization header; the Task Service validates it)
   ↓
3. API Gateway → Task Service
   ↓
4. Task Service, in one database transaction:
   - Saves task to task_db
   - Writes two outbox rows: a BullMQ "task.created" job (delivers the notification) and a Kafka "task.created" event (consumed by Search, not by Notification)
   ↓
5. Outbox relay (inside Task Service, polls about once a second):
   - Enqueues the job in Redis and publishes the event to Kafka, then marks each row sent
   - Retries a failed row with backoff and dead-letters it after the last attempt
   ↓
6. Queue Worker (background):
   - Picks up job from Redis
   - Calls Notification Service with a short-lived service token
   ↓
7. Notification Service:
   - Saves notification to notification_db
   - Publishes live update via Socket.IO (`/notifications` namespace)
   - Sends email via Mailpit (when email channel is used)
```

### Real-time notification stream
```
1. Client opens a Socket.IO connection to Notification Service
   - Namespace: /notifications
   - Auth: JWT in handshake auth.token (or the Authorization header); a token in
     the query string is rejected
   ↓
2. Server joins socket to room user:{userId}
   ↓
3. When the queue worker delivers a create or completion, or Kafka emits task.updated / task.deleted
   - Notification Service persists in-app notification
   - Same payload is pushed to connected clients in that user room
```

Try it locally with `examples/websocket-client.html`.

---

## 🧰 Why This Stack?

| Technology | Reason |
|-----------|--------|
| **NestJS** | Enterprise-grade, TypeScript-first, modular architecture |
| **PostgreSQL** | ACID compliance, one DB per service |
| **Prisma** | Type-safe ORM, auto-migrations, excellent DX |
| **BullMQ** | Industry-standard Node.js job queue, Redis-backed |
| **Docker** | Consistent environments, easy orchestration |

---

## 🎯 What This Demonstrates

✅ **Microservices expertise**: Service decomposition, API Gateway, database per service
✅ **Message-driven architecture**: BullMQ job queues + Kafka event streaming, published through a transactional outbox
✅ **Search & caching**: Elasticsearch full-text search, Redis cache-aside with invalidation
✅ **Resilience patterns**: Circuit breaker (opossum) to prevent cascading failures
✅ **Observability**: Prometheus metrics + Grafana dashboards + OpenTelemetry traces in Jaeger
✅ **Modern stack mastery**: NestJS, Prisma, PostgreSQL, Redis, Kafka, Elasticsearch
✅ **DevOps capabilities**: Docker Compose, Kubernetes manifests, Helm chart
✅ **Enterprise patterns**: JWT auth, circuit breaking, health checks
✅ **Scalability**: Each service can scale independently, HPA-driven autoscaling

---

## 🔍 Scope and Limitations

This repository is a learning/reference project: it demonstrates microservices
patterns end to end, but it has not been hardened the way a real production
deployment would need to be. Treat it as a study of the patterns, not a
turnkey production system.

**What is tested:** Jest unit tests cover the security- and correctness-sensitive
logic in each service: auth-service (password hashing, JWT issue/verify, login
failure paths; its refresh token spec against a real PostgreSQL runs in CI only), api-gateway's circuit breaker (open/fallback/half-open recovery),
task-service, user-service, and notification-service CRUD with ownership checks,
queue-worker's job dispatch and failure propagation, and search-service's query
construction. Trivial passthrough controllers and DTOs are not separately unit
tested.

**Type safety:** `strictNullChecks` is enabled in every service's `tsconfig.json`
(see table below). Other `strict` family flags (`strict`, `noImplicitAny`,
`strictBindCallApply`) remain off across the board.

| Service | strictNullChecks |
|---------|-------------------|
| api-gateway | ✅ enabled |
| auth-service | ✅ enabled |
| user-service | ✅ enabled |
| task-service | ✅ enabled |
| notification-service | ✅ enabled |
| search-service | ✅ enabled |
| queue-worker | ✅ enabled |

**What is not hardened:**
- Secrets management: JWT secrets, DB credentials, and SMTP config are read
  from plain environment variables. `JWT_SECRET` and `SERVICE_JWT_SECRET` have
  no fallback: services refuse to start without a value of 32 or more
  characters with at least 10 different ones, no leading or trailing
  whitespace, not a placeholder such as `REPLACE-ME` or `changeme`, and not one
  short pattern repeated. These checks catch obvious placeholders only, so
  generate real values with `openssl rand -base64 48`. `SERVICE_JWT_SECRET`
  reaches only queue-worker and notification-service, so a service that
  verifies user tokens cannot mint service tokens. Compose also refuses to
  start without `POSTGRES_PASSWORD` and `GRAFANA_ADMIN_PASSWORD`, and publishes
  every datastore port on 127.0.0.1 only. There is no vault/KMS integration.
- Refresh token reuse revokes the whole token family, and that has costs.
  Two concurrent refreshes of one token count as reuse (there is no grace
  window, because a grace window would let a thief who wins the race keep the
  family), so a client with several tabs must share one refresh request or
  its user is signed out. A sequential retry after a lost response counts as
  reuse as well, because the first call already rotated the token: that user
  is signed out too. Rotation and revocation are serialised per family with a
  Postgres advisory lock, so a revocation always sees a successor that a
  rotation in flight inserted. A request that cannot get that lock within 2
  seconds (`lock_timeout`) answers 409 ("Refresh already in progress, retry";
  logout says "Logout already in progress, retry") and changes nothing. It is
  not a 503 because the gateway's circuit breaker counts 502, 503 and 504 as
  failures of a whole downstream service, so one busy family would count
  against every user. Clients must retry a 409 from `/auth/refresh` or
  `/auth/logout` explicitly, because generic retry middleware usually retries
  only 503 and 429. Lock contention is a 4xx, so it is invisible to 5xx alerts
  and to the breaker; the trace is the warning log line "Timed out waiting for
  the lock of token family". Revocation covers refresh tokens only: an
  access token that was already issued stays valid until it expires, up to 15
  minutes, including after a logout. Rotated rows stay in the table until they
  expire (7 days by default). Expired rows of every user are deleted in
  batches of 1000 (at most 5 batches) by a purge that a login or refresh
  starts after it has committed. The purge runs in the background, so the
  request never waits for it, and only one runs per instance at a time. It
  picks rows with `FOR UPDATE SKIP LOCKED`, so it never waits on a family
  delete, and only rows that expired more than a minute ago, so a database
  clock that runs ahead of the service clock cannot remove a row whose token
  still verifies. Each purge batch runs with a 5 second `statement_timeout`,
  so a stuck statement is cancelled instead of blocking later purges on that
  instance. A purge failure is logged and never fails the request.
- Refresh tokens are stored as SHA-256 hashes, so a leaked database holds no
  usable token. The migration hashes the tokens that the previous version
  stored in plaintext (`encode(sha256(convert_to("token", 'UTF8')), 'hex')`,
  the same value the service computes), so existing sessions survive the
  deploy. The statement skips values that are already 64 hex characters, so
  running it again leaves hashed rows unchanged. During a rolling deploy,
  pods still on the old image cannot match the hashed rows: their users get a
  401 and log in again. Rows that old pods insert after the migration stay
  plaintext, never match a new pod, and expire within 7 days. Rolling back to
  the old image signs everyone out once, because it cannot match any hashed
  row.
- Neither the gateway nor the auth service rate-limits `/auth/*` (no nginx or
  ingress rule and no throttler), so login and refresh attempts are not
  throttled. A refresh holds a pooled database connection while it waits for
  its family lock. The wait is bounded by `lock_timeout` of 2 seconds, after
  which the request answers 409, so a burst of refreshes of one family can
  occupy connections for at most that long each.
- The client address in the refresh warnings is `req.ip`: the address of the
  immediate peer (the gateway when behind it), because the service does not
  enable Express `trust proxy`.
- No multi-node deployment testing: the Kubernetes manifests and Helm chart
  are provided and dry-run validated, but have not been exercised against a
  real multi-node cluster under load.
- No load/chaos testing of the circuit breaker, retry, or cache-invalidation
  paths beyond the unit tests listed above.
- No end-to-end test suite exercising the full request path across services.

---

## 📝 License

MIT License. See [LICENSE](./LICENSE) for details.

---

## 👤 Author

**Faiz Khairi**
- GitHub: [@faizkhairi](https://github.com/faizkhairi)
- LinkedIn: [linkedin.com/in/faizkhairi](https://www.linkedin.com/in/faizkhairi/)
- Website: [faizkhairi.github.io](https://faizkhairi.github.io)

---

## ⭐ Support

If you find this project helpful, please give it a star! ⭐

Built with ❤️ to showcase microservices architecture patterns.
