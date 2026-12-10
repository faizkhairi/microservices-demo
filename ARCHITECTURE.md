# Microservices Demo: Architecture Design

**Tech Stack:** NestJS (7 services)
**Purpose:** Reference implementation of microservices patterns demonstrating enterprise architecture concepts
**Author:** Faiz Khairi
**Date:** 2026-02-15

---

## Executive Summary

A **7-service microservices architecture** showcasing:
- **API Gateway pattern**: Entry point for the auth, user, task and notification APIs, with routing and a circuit breaker per service
- **Service decomposition**: Domain-driven design with clear service boundaries
- **Database per service**: Each service owns its data (PostgreSQL per service)
- **Message-driven architecture**: BullMQ + Redis jobs and Kafka events, published through a transactional outbox in the Task Service
- **Search**: Elasticsearch index kept up to date from Kafka events
- **Observability**: Prometheus metrics, Grafana dashboards and OpenTelemetry traces in Jaeger
- **JWT authentication**: Each service verifies the user token itself; the queue worker calls the notification service with a service-scoped token
- **Docker orchestration**: 19-container local development environment (Docker Compose)
- **Modern stack**: NestJS, Prisma ORM, PostgreSQL, Redis, Kafka, Elasticsearch

---

## Service Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│               CLIENT (browser or any HTTP client)                │
│                  No UI ships in this repository                  │
└────────────────────────────┬────────────────────────────────────┘
                             │
                             │ HTTP
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│                     API GATEWAY (NestJS)                         │
│                Port 4000 - Routing, Circuit Breaker              │
└──┬──────────┬──────────┬──────────┬─────────────────────────────┘
   │          │          │          │
   │ HTTP     │ HTTP     │ HTTP     │ HTTP
   ▼          ▼          ▼          ▼
┌─────┐  ┌────────┐  ┌──────┐  ┌──────────────┐  ┌──────────────┐
│AUTH │  │ USER   │  │TASK  │  │NOTIFICATION  │  │QUEUE WORKER  │
│SVC  │  │SERVICE │  │SVC   │  │SERVICE       │◄─│(BullMQ)      │
│4001 │  │  4002  │  │4003  │  │    4004      │  │Background    │
└─────┘  └────────┘  └──────┘  └──────────────┘  └──────────────┘
   │          │          │          │                    ▲
   │          │          │          │                    │
   ▼          ▼          ▼          ▼                    │
┌─────┐  ┌────────┐  ┌──────┐  ┌──────────────┐         │
│Auth  │  │User    │  │Task  │  │Notification  │         │
│DB    │  │DB      │  │DB    │  │DB            │         │
│PG    │  │PG      │  │PG    │  │PG            │         │
└─────┘  └────────┘  └──────┘  └──────────────┘         │
                                                          │
┌─────────────────────────────────────────────────────────┘
│                    REDIS (Message Queue)
│              BullMQ for async job processing
│        Task Service enqueues jobs, Queue Worker consumes
└────────────────────────────────────────────────────────────────┘
```

The gateway proxies only auth, users, tasks and notifications. The Queue Worker is not
behind the gateway: it consumes BullMQ jobs from Redis (queued by the Task Service) and calls the
Notification Service directly over HTTP (the `◄─` arrow). Search Service (port 4005, not drawn)
indexes tasks from Kafka events and is reached directly, not through the gateway.
The Task Service also publishes task events to Kafka (and the jobs to Redis) through its
transactional outbox; the Notification and Search services consume them (see the Task Service
section and [ADR 005](./docs/adr/005-outbox-over-saga.md)).

---

## Service Breakdown

### 1. **API Gateway (NestJS)**: Port 4000
**Responsibility:** Single entry point for all client requests

**Tech Stack:**
- NestJS with Express
- Proxy to downstream services (@nestjs/axios)
- Circuit breaker (opossum) and Prometheus metrics (prom-client)

**Features:**
- Route-based service proxying
  - `/api/auth/*` → Auth Service (4001)
  - `/api/users/*` → User Service (4002)
  - `/api/tasks/*` → Task Service (4003)
  - `/api/notifications/*` → Notification Service (4004)
- The gateway does not authenticate. The Authorization header is forwarded as
  is; each downstream service validates it. Hop-by-hop headers are not
  forwarded.
- Per-service circuit breaker (opossum), state at `/health/circuit`. It counts
  only network errors, timeouts and 502/503/504 answers as failures; any other
  status, 500 included, is relayed to the client and does not count. It opens
  when more than half of the calls fail once 10 calls have been seen, answers
  503 while open, and probes again after 30 seconds. Downstream calls are
  cancelled after 4.5 seconds, just under the breaker's 5 second timeout.
- CORS configuration
- Health check endpoint (`/health`) and Prometheus metrics (`/metrics`, optionally behind a bearer token set with `METRICS_TOKEN`)

**Routing Table:**
```typescript
{
  '/api/auth/*': 'http://auth-service:4001',
  '/api/users/*': 'http://user-service:4002',
  '/api/tasks/*': 'http://task-service:4003',
  '/api/notifications/*': 'http://notification-service:4004'
}
```

**Environment Variables:**
```env
AUTH_SERVICE_URL=http://auth-service:4001
USER_SERVICE_URL=http://user-service:4002
TASK_SERVICE_URL=http://task-service:4003
NOTIFICATION_SERVICE_URL=http://notification-service:4004
CORS_ORIGIN=http://localhost:3000
METRICS_TOKEN=<optional; when set, /metrics needs Authorization: Bearer>
```

---

### 2. **Auth Service (NestJS)**: Port 4001
**Responsibility:** Authentication and JWT token management

**Tech Stack:**
- NestJS with Passport + JWT
- Prisma ORM
- PostgreSQL (auth_db)
- bcrypt for password hashing

**Database Schema:**
```prisma
model User {
  id        String   @id @default(uuid())
  email     String   @unique
  password  String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

model RefreshToken {
  id        String    @id @default(uuid())
  userId    String
  token     String    @unique  // SHA-256 hex of the token, never the token itself
  expiresAt DateTime
  createdAt DateTime  @default(now())
  familyId  String    @default(dbgenerated("(gen_random_uuid())::text"))  // one per login, shared by its rotated successors
  rotatedAt DateTime?  // set when the token is exchanged; the row stays so a replay is recognised

  @@index([userId])
  @@index([familyId])
  @@index([expiresAt])
}
```

**API Endpoints** (the service's own paths; through the gateway each one is prefixed with `/api`):
- `POST /auth/register`: Create new user (password → bcrypt hash)
- `POST /auth/login`: Email + password → JWT access token (15min) + refresh token (7d)
- `POST /auth/refresh`: Refresh token → new access token and new refresh token in the same family. The old row is marked rotated, so each token works once. Presenting a rotated token (reuse) deletes its whole family, logs a warning and answers 401; the user's other families (other devices) are untouched. Two concurrent refreshes of one token, or a retry after a lost response, count as reuse, so clients must single-flight their refresh. Rotation and revocation are serialised per family (a Postgres advisory lock, with the row read again after the lock). A request that cannot get the lock within 2 seconds (`lock_timeout`) answers 409 and changes nothing (not 503: the gateway's circuit breaker counts 502, 503 and 504 as failures of the whole downstream service, and one busy family must not count against every user). Clients must retry a 409 from `/auth/refresh` or `/auth/logout` explicitly, because generic retry middleware usually retries only 503 and 429. Lock contention is a 4xx, so it is invisible to 5xx alerts and to the breaker; the trace is the warning log line "Timed out waiting for the lock of token family". A valid refresh token with no stored row (logged out or revoked) is only a 401 and a warning. The warnings carry the client address and user agent (the controller passes `req.ip` and the `user-agent` header; never the token or its hash). A row whose stored expiry has passed while its JWT still verifies gets the same 401 ("Invalid refresh token"); that check is defensive and unreachable in normal operation, because `expiresAt` equals the JWT `exp`
- `POST /auth/logout`: Delete the whole family of the given refresh token (under the same family lock; a wait past `lock_timeout` answers 409), whether that token is current or already rotated. An unknown token is a no-op success. Access tokens already issued stay valid until they expire, up to 15 minutes
- `GET /auth/me`: Get current user from JWT (protected)

**Token Structure:** HS256 only, verified with `iss: auth-service`. The access token:
```json
{
  "sub": "uuid",
  "email": "user@example.com",
  "iss": "auth-service",
  "jti": "random uuid",
  "iat": 1234567890,
  "exp": 1234568790
}
```
The refresh token has the same claims plus `typ: refresh`, so it cannot be used as an access token.

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@auth-db:5432/auth_db
JWT_SECRET=<generate with: openssl rand -base64 48; the service will not start with fewer than 32 characters>
JWT_EXPIRES_IN=15m
REFRESH_TOKEN_EXPIRES_IN=7d
```

---

### 3. **User Service (NestJS)**: Port 4002
**Responsibility:** User profile and account management

**Tech Stack:**
- NestJS
- Prisma ORM
- PostgreSQL (user_db)

**Database Schema:**
```prisma
model UserProfile {
  id        String   @id @default(uuid())
  userId    String   @unique  // Links to Auth Service user ID
  name      String?
  bio       String?
  avatar    String?
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}
```

**API Endpoints:**
- `GET /users/:id`: Get a user profile (protected, any signed-in user; a missing profile is created on first read). Cached in Redis for 60 seconds
- `PATCH /users/:id`: Update user profile (protected, owner only)
- `GET /users`: List profiles with pagination (protected, any signed-in user; there is no admin role)
- `DELETE /users/:id`: Delete the profile (protected, owner only; the row is deleted, not soft-deleted)

**Authorization:**
- All endpoints require a valid JWT token
- `userId` comes from the token's `sub` claim
- Owner-only endpoints (`PATCH`, `DELETE`): `req.user.userId === params.id`, otherwise 403

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@user-db:5432/user_db
JWT_SECRET=<generate with: openssl rand -base64 48>
```

---

### 4. **Task Service (NestJS)**: Port 4003
**Responsibility:** Task management and business logic

**Tech Stack:**
- NestJS
- Prisma ORM
- PostgreSQL (task_db)
- Transactional outbox with a relay that publishes to BullMQ (jobs) and Kafka (events)
- BullMQ client and KafkaJS producer

**Database Schema:**
```prisma
model Task {
  id          String   @id @default(uuid())
  userId      String   // Owner of the task
  title       String
  description String?
  status      TaskStatus @default(PENDING)
  priority    Priority   @default(MEDIUM)
  dueDate     DateTime?
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}

enum TaskStatus {
  PENDING
  IN_PROGRESS
  COMPLETED
  CANCELLED
}

enum Priority {
  LOW
  MEDIUM
  HIGH
  URGENT
}

// One row per destination of a task change, written in the same transaction
// as the change. A relay publishes it. Abridged: see prisma/schema.prisma.
model OutboxEvent {
  id            String        @id @default(uuid())
  seq           BigInt        @default(autoincrement())  // per-task publish order
  channel       OutboxChannel // KAFKA or BULLMQ
  eventType     String        // task.created, task.updated, ...
  aggregateId   String        // task id, also the Kafka message key
  payload       Json
  attempts      Int           @default(0)
  sentAt        DateTime?     // null until published
  failedAt      DateTime?     // set when dead-lettered
  nextAttemptAt DateTime?     // backoff
  traceContext  Json?         // traceparent and tracestate of the request
}
```

**API Endpoints:**
- `POST /tasks`: Create task (protected; writes the outbox rows that lead to a notification and a search index update)
- `GET /tasks`: List user's tasks with filtering/pagination (protected)
- `GET /tasks/:id`: Get task details (protected, owner only)
- `PATCH /tasks/:id`: Update task (protected, owner only)
- `DELETE /tasks/:id`: Delete task (protected, owner only)

**Business Logic:**
- Create, update and delete write the task row and its outbox rows in one database transaction, so a committed change cannot lose its events and a failed one announces nothing
- Create: a `task.created` BullMQ job (Queue Worker sends the notification) and a `task.created` Kafka event (Search indexes it)
- Update: a `task.updated` Kafka event carrying `becameCompleted`, plus a `task.completed` BullMQ job (Queue Worker sends the completion notification) when the status first becomes `COMPLETED`
- Delete: a `task.deleted` Kafka event
- The relay (inside the Task Service) claims one due row at a time with `FOR UPDATE SKIP LOCKED`, publishes it under a timeout and marks it sent. A failed row is retried with exponential backoff (1 s base, 300 s cap) and dead-lettered (`failedAt`) after 24 attempts. Rows of one task and channel are published in `seq` order. Sent rows are purged after `OUTBOX_RETENTION_HOURS` (168). Delivery is at-least-once: consumers drop repeats by event id (notification service: its Kafka consumer, and its `/notifications/send` route, which the worker calls with `queue:<job id>`), job id (BullMQ) and external version (search service, `seq`). Replay of dead-lettered rows is described in the README ("Outbox operations"); the decision is in [ADR 005](./docs/adr/005-outbox-over-saga.md)

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@task-db:5432/task_db
JWT_SECRET=<generate with: openssl rand -base64 48>
REDIS_HOST=redis
REDIS_PORT=6379
KAFKA_BROKERS=kafka:29092
# Optional relay settings and their defaults:
# OUTBOX_RELAY_ENABLED=true  OUTBOX_POLL_INTERVAL_MS=1000  OUTBOX_BATCH_SIZE=50
# OUTBOX_MAX_ATTEMPTS=24  OUTBOX_BACKOFF_BASE_MS=1000  OUTBOX_BACKOFF_CAP_MS=300000
# OUTBOX_PUBLISH_TIMEOUT_MS=5000  OUTBOX_RETENTION_HOURS=168
```

---

### 5. **Notification Service (NestJS)**: Port 4004
**Responsibility:** Multi-channel notifications (email, in-app)

**Tech Stack:**
- NestJS
- Prisma ORM
- PostgreSQL (notification_db)
- Nodemailer (SMTP)
- Mailpit (dev email testing)
- Kafka consumer for `task.updated` and `task.deleted` (stores an in-app notification per event; an update with `becameCompleted: true` is skipped because the `task.completed` job delivers it) and a Socket.IO gateway (`/notifications` namespace) that pushes them to the user's room

**Database Schema:**
```prisma
model Notification {
  id        String   @id @default(uuid())
  userId    String
  type      NotificationType
  channel   NotificationChannel
  subject   String?
  message   String
  read      Boolean  @default(false)
  sourceEventId String? @unique  // outbox event id (or queue:<job id> from the send route), so a repeat is stored once
  createdAt DateTime @default(now())
}

enum NotificationType {
  INFO
  SUCCESS
  WARNING
  ERROR
}

enum NotificationChannel {
  EMAIL
  IN_APP
}
```

**API Endpoints:**
- `POST /notifications/send`: Create a notification (service callers only: needs a JWT signed with `SERVICE_JWT_SECRET` with `typ: service`, `iss: queue-worker` and `aud: notification-service`, which the queue worker signs for 60 seconds; a user token gets 401). An optional `eventId` (`queue:` followed by non-space characters, at most 200 characters in all) makes a repeated call create nothing and answer `{ id, deduped: true }` (`id` is null if the first row was deleted since), or 409 if the id belongs to another user's notification
- `GET /notifications`: Get user's notifications (protected)
- `PATCH /notifications/:id/read`: Mark as read (protected)
- `DELETE /notifications/:id`: Delete notification (protected)

**Email Templates:**
- `task-created.hbs`: Welcome email when user creates first task
- `task-completed.hbs`: Congratulations email

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@notification-db:5432/notification_db
JWT_SECRET=<generate with: openssl rand -base64 48>
SERVICE_JWT_SECRET=<generate a second value with: openssl rand -base64 48, different from JWT_SECRET>
SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_FROM=noreply@microservices-demo.local
SMTP_USER=
SMTP_PASS=
KAFKA_BROKERS=kafka:29092
```

---

### 6. **Queue Worker (NestJS)**: Background Process
**Responsibility:** Async job processing with BullMQ

**Tech Stack:**
- NestJS
- BullMQ (job queue)
- Redis (message broker)
- Axios (HTTP client for calling Notification Service)

**Job Queues:**
1. **`task.created`**: Send a notification when a task is created
2. **`task.completed`**: Send a congratulations notification

Jobs are retried: each is added with `attempts: 8` and an exponential `backoff`
with a 2 s base and jitter 0.5, about 2 to 4 minutes in total (127 s to 254 s), about 3 on
average, and each call has a 10 s timeout. A 4xx response other than 408 and 429, or
an error that is not an HTTP error, fails the job at once (`UnrecoverableError`).
The send route dedupes by event id (`queue:<job id>`) and answers a repeat with
`{ id, deduped: true }` (409 if the id belongs to another user), so the realtime
push happens at most once on a retried call. Deploy the notification service
before the queue worker: the old route rejects `eventId` with 400, which the
worker treats as terminal. A job that fails for good stays in BullMQ's failed
set, which is unbounded on purpose because replay needs it (see
[ADR 002](./docs/adr/002-bullmq-alongside-kafka.md)).

**Job Processor:**
```typescript
@Processor('task')
export class TaskProcessor extends WorkerHost {
  async process(job: Job) {
    // task.created and task.completed both end in a call like this, with a
    // short-lived service JWT (typ: 'service') signed with SERVICE_JWT_SECRET in the Authorization header.
    await axios.post(
      `${process.env.NOTIFICATION_SERVICE_URL}/notifications/send`,
      { userId: job.data.userId, type: 'INFO', channel: 'IN_APP', subject: 'New Task Created', message: '...' },
      { headers: { Authorization: `Bearer ${signServiceToken()}` } },
    );
  }
}
```

**Environment Variables:**
```env
REDIS_HOST=redis
REDIS_PORT=6379
NOTIFICATION_SERVICE_URL=http://notification-service:4004
SERVICE_JWT_SECRET=<generate with: openssl rand -base64 48, different from JWT_SECRET>
```

---

## Infrastructure

### Docker Compose Services

`docker-compose.yml` starts 19 containers. Every published port is bound to
`127.0.0.1`. Compose refuses to start until `JWT_SECRET`, `SERVICE_JWT_SECRET`,
`POSTGRES_PASSWORD` and `GRAFANA_ADMIN_PASSWORD` are set in `.env`
(see `.env.example`).

| Group | Containers (host port) |
|-------|------------------------|
| Services | `api-gateway` (4000), `auth-service` (4001), `user-service` (4002), `task-service` (4003), `notification-service` (4004), `search-service` (4005), `queue-worker` (listens on 3000 in its container, no routes, no published port) |
| Databases | `auth-db` (5432), `user-db` (5433), `task-db` (5434), `notification-db` (5435): PostgreSQL 16, one per service |
| Messaging and search | `zookeeper` (2181), `kafka` (9092), `redis` (6379), `elasticsearch` (9200) |
| Tooling | `mailpit` (SMTP 1025, UI 8025), `jaeger` (UI 16686), `prometheus` (9090), `grafana` (3001) |

Each service container gets `OTEL_SERVICE_NAME` and
`OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318`, and its own `DATABASE_URL`
built from `POSTGRES_PASSWORD`. Services wait for their datastores through
health checks (`depends_on` with `condition: service_healthy`).
The four database-backed services run `prisma migrate deploy` when their container starts.

---

## Repository Structure

```
microservices-demo/
├── services/
│   ├── api-gateway/            # proxy/ (routes, circuit breaker, raw-body middleware),
│   │                           # metrics/ (http metrics, optional /metrics token), health/
│   ├── auth-service/           # auth/ (controller, service, jwt-secret), prisma/
│   ├── user-service/           # users/ (controller, service), auth/ (JWT strategy), prisma/
│   ├── task-service/           # tasks/, outbox/ (relay, replay CLI, config), kafka/ (producer),
│   │                           # queue/ (BullMQ producer, trace context), auth/, prisma/
│   ├── notification-service/   # notifications/, kafka/ (consumer), realtime/ (Socket.IO),
│   │                           # email/ (Nodemailer, Handlebars templates), auth/ (user and service JWT)
│   ├── search-service/         # search/ (Elasticsearch), kafka/ (consumer)
│   └── queue-worker/           # processors/ (task processor), auth/ (service token)
│                               # every service also has src/tracing.ts and src/tracing-init.ts
│                               # (the four database services have prisma/schema.prisma and migrations)
├── k8s/                        # Deployments, Services, ConfigMap, Secret template, Ingress, HPA
├── helm/microservices-demo/    # Helm chart
├── prometheus/                 # prometheus.yml (scrapes the API Gateway)
├── grafana/provisioning/       # datasource and dashboard
├── docs/adr/                   # architecture decision records
├── examples/                   # WebSocket client and an end-to-end script
├── docker-compose.yml          # Full stack orchestration
├── .env.example
├── README.md
├── ARCHITECTURE.md             # This file
└── .github/workflows/ci.yml    # Build and test each service
```

---

## Technology Choices

| Layer | Technology | Why |
|-------|-----------|-----|
| **Backend** | NestJS | Enterprise-grade Node.js framework, TypeScript-first, modular architecture |
| **Database** | PostgreSQL 16 | Relational DB, one per service (microservices pattern) |
| **ORM** | Prisma | Type-safe, auto-migrations, consistent with boilerplates |
| **Job queue** | BullMQ + Redis | Industry-standard job queue for Node.js, used in production projects |
| **Event bus** | Kafka (KafkaJS) | Fan-out to independent consumers and a durable log (see [ADR 002](./docs/adr/002-bullmq-alongside-kafka.md)) |
| **Search** | Elasticsearch 8 | Full-text search over tasks, indexed from Kafka events |
| **Tracing** | OpenTelemetry + Jaeger | One trace across HTTP, the outbox, Kafka and BullMQ (see [ADR 006](./docs/adr/006-opentelemetry-tracing.md)) |
| **Auth** | JWT (Passport) | Stateless authentication, secure inter-service communication |
| **Email** | Nodemailer + Mailpit | SMTP-agnostic, Mailpit for dev testing (same as boilerplates) |
| **Containerization** | Docker + Docker Compose | Multi-service orchestration |
| **CI/CD** | GitHub Actions | Automated build validation |

---

## Data Flow Examples

### 1. User Registration Flow
```
1. Client submits the registration form
   ↓
2. POST /api/auth/register → API Gateway
   ↓
3. API Gateway proxies → Auth Service
   ↓
4. Auth Service:
   - Validates email uniqueness
   - Hashes password with bcrypt
   - Creates user in auth_db
   - Returns success
   ↓
5. Client redirects to login
```

### 2. Create Task Flow (with async notification)
```
1. Client creates a task
   ↓
2. POST /api/tasks → API Gateway
   ↓
3. API Gateway:
   - Forwards the Authorization header
   - Proxies → Task Service
   ↓
4. Task Service:
   - Validates the JWT and extracts userId from it
   - In one database transaction, creates the task in task_db and writes two
     outbox rows (a BullMQ "task.created" job and a Kafka "task.created" event)
   - Returns the task to the client
   ↓
5. Outbox relay (in the Task Service, polls about once a second):
   - Enqueues the job in Redis and publishes the event to Kafka
   - Marks each row sent; a failed row is retried with backoff
   ↓
6. Queue Worker (background):
   - Picks up "task.created" job from Redis
   - Calls Notification Service via HTTP with a short-lived service token
   ↓
7. Notification Service:
   - Creates in-app notification in notification_db
   ↓
8. Kafka consumer (independent of steps 6 and 7):
   - Search Service indexes the task in Elasticsearch with `seq` as the version
   - Notification Service does not consume `task.created`: step 7 is the only create notification
```

### 3. Get User Profile Flow
```
1. Client requests a profile
   ↓
2. GET /api/users/:id → API Gateway (with JWT in Authorization header)
   ↓
3. API Gateway:
   - Forwards the Authorization header
   - Proxies → User Service
   ↓
4. User Service:
   - Validates the JWT (any signed-in user may read any profile)
   - Returns the profile from Redis if cached (60 s), otherwise reads user_db,
     creating the profile on first read
   - Returns profile data
   ↓
5. Client renders the profile
```

---

## Security Considerations

### Authentication
- **JWT tokens** with 15-minute expiration, HS256 only, issuer `auth-service`
- **Refresh tokens** stored in auth_db with 7-day expiration, rotated in families (OAuth 2.0 Security BCP). Each one works once: refreshing marks the old row rotated and issues a new pair in the same family. Reuse of a rotated token, or the losing side of a concurrent refresh, deletes the whole family and answers 401. There is no grace window, so a thief who wins a race does not keep the family, and a sequential retry after a lost response is reuse too. Rotation and revocation are serialised per family, so a revocation always sees a successor inserted by a rotation in flight. Only the SHA-256 hash of a token is stored. The migration hashes the plaintext rows of the previous version with the same expression the service uses (`encode(sha256(convert_to("token", 'UTF8')), 'hex')`), so existing sessions survive the deploy; the statement skips values that are already 64 hex characters, so running it again leaves hashed rows unchanged. During a rolling deploy, pods still on the old image cannot match hashed rows (their users get a 401 and log in again), rows those pods insert after the migration stay plaintext and expire within 7 days, and rolling back to the old image signs everyone out once. A purge that a login or refresh starts after it has committed deletes expired rows of every user in batches. It runs in the background (one per instance at a time), skips rows locked by a family delete (`FOR UPDATE SKIP LOCKED`), runs each batch under a 5 second `statement_timeout`, leaves rows that expired less than a minute ago so clock skew cannot remove a row whose JWT still verifies, and is best effort: a failed purge is logged and never fails the request. An access token that was already issued stays valid until it expires, up to 15 minutes, after a revocation or a logout
- **Bcrypt** password hashing (salt rounds: 10)
- **Token validation** in each service that has protected routes, with the shared secret (the gateway does not validate tokens)
- **Secrets fail fast**: `JWT_SECRET` and `SERVICE_JWT_SECRET` have no default. A service refuses to start with fewer than 32 characters, fewer than 10 distinct characters, a placeholder or a repeated pattern. Compose also requires `POSTGRES_PASSWORD` and `GRAFANA_ADMIN_PASSWORD`
- **WebSocket**: the Socket.IO handshake takes the token from `auth.token` or the `Authorization` header, never from the query string
- **Network exposure**: every compose port is bound to `127.0.0.1`. `GET /search` on the Search Service verifies the user access token (the same HS256, issuer and no-`typ` rules as the other services) and filters by the token's user, rejecting any `userId` query parameter with 400. It is still reached directly rather than through the gateway, so it stays on loopback. Indexed documents trust the `userId` in the Kafka event, so broker access must be limited to the Task Service as the only producer of the `task.*` topics

### Authorization
- **Owner-only access** for tasks and notifications, and for updating or deleting a profile (JWT userId check)
- Any signed-in user can read any profile and list profiles. There is no admin role

### Inter-Service Communication
- **JWT propagation** from API Gateway to downstream services
- Services validate JWT independently (shared secret)
- **Service-to-service auth:** the queue worker has no user token, so it signs a 60-second JWT (`typ: service`, `iss: queue-worker`, `aud: notification-service`) with `SERVICE_JWT_SECRET` for its calls to the notification service. That secret is held only by the queue worker and the notification service and must differ from `JWT_SECRET`, so a service that verifies user tokens cannot mint service tokens. The notification service rejects user tokens on the send route with 401

### Rate Limiting
- Neither the gateway nor the auth service rate-limits `/auth/*`: there is no nginx or ingress rule and no throttler is installed. A throttler would be the usual addition
- Brute-force protection on the login endpoint, and any limit on refresh attempts, would need it
- A refresh holds a pooled database connection while it waits for its family lock. The wait is bounded by `lock_timeout` of 2 seconds, after which the request answers 409

### CORS
- Allowed origin set with `CORS_ORIGIN` at the API Gateway (default `http://localhost:3000`)
- Credentials allowed for cookie-based sessions (future enhancement)

---

## Deployment Strategy

### Development (Local)
```bash
docker compose up
```
- 19 containers: 7 services, 4 databases, Kafka and Zookeeper, Elasticsearch, Redis, Mailpit, Jaeger, Prometheus and Grafana
- API Gateway: http://localhost:4000
- Mailpit UI: http://localhost:8025
- Jaeger UI: http://localhost:16686
- Prometheus: http://localhost:9090
- Grafana: http://localhost:3001

The repository ships the Docker Compose file, the Kubernetes manifests (`k8s/`) and
the Helm chart. The staging and production lists below are suggestions, not
configuration in this repository.

### Staging (Cloud)
- **API Gateway + Services:** AWS EC2 with Docker Compose
- **Databases:** AWS RDS PostgreSQL (managed)
- **Redis:** AWS ElastiCache
- **Email:** Any SMTP provider (Resend, Mailgun, SendGrid)

### Production (Enterprise)
- **Services:** Kubernetes (EKS) with one deployment per service
- **Databases:** RDS Multi-AZ with automated backups
- **Redis:** ElastiCache with replication
- **Monitoring:** CloudWatch, Prometheus + Grafana
- **Secrets:** AWS Secrets Manager

---

## Testing Strategy

### Unit Tests
- Each service has Jest tests for business logic
- Target: 80% code coverage

### Integration Tests
- Some specs boot a Nest app on an ephemeral port and call it over real HTTP with `node:http` (Supertest is not a dependency)
- Auth service: `auth.service.pg.spec.ts` runs the real service against a real PostgreSQL (rotation, reuse, the purge, also from a session whose time zone is not UTC, the migration's hash expression and a second run of it). Two concurrent refreshes alone do not prove the advisory lock, because row locks give the same outcome. The lock tests hold the family lock in a separate transaction and check that a refresh and a logout stay pending until it is released, that a reuse racing a refresh of its successor leaves no row of the family, that a wait past `lock_timeout` answers 409 with the token row unchanged, and that a row lock wait after the family lock is held is not cut short by that limit; a no-op lock fails them. It is skipped unless `AUTH_PG_TEST_DATABASE_URL` is set, and the `migrations` CI job sets it
- Not yet in the repository: database integration tests for the other services (for example with Testcontainers)

### E2E Tests (planned, not in the repository)
- Browser tests for critical user flows, for example with Playwright:
  - User registration → login → create task → view dashboard
  - Task completion → notification received

### Load Tests (planned, not in the repository)
- k6 or Artillery for API Gateway performance testing
- Target: 1000 RPS with <100ms p95 latency

---

## Monitoring & Observability

### Logging
- **Logging** uses NestJS's built-in `Logger` in some services and `console` output in others. No logging library (such as Winston or Pino) and no structured JSON output is configured
- **Correlation across services** by trace context (see [ADR 006](./docs/adr/006-opentelemetry-tracing.md)); no separate correlation-ID header is generated
- **Log aggregation** is not set up; the services write to stdout, so any container log collector can pick them up

### Metrics
- **Prometheus** scrapes the API Gateway `/metrics` endpoint; other services do not expose metrics yet
- **Grafana** dashboards for visualization

### Health Checks
- Health endpoints: the gateway answers `/health`, and each service answers `/<prefix>/health` (`/auth/health`, `/users/health`, `/tasks/health`, `/notifications/health`, `/search/health`) without a token. The queue worker serves no routes
- Docker Compose health checks on the datastores (the four databases, Zookeeper, Kafka, Elasticsearch and Redis)
- Kubernetes liveness and readiness probes on the api-gateway Deployment only

### Tracing
- OpenTelemetry tracing, off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set (the compose file points it at Jaeger).
- A task change keeps one trace across the outbox: the relay restores the context stored on the outbox row before it publishes, and a BullMQ job carries `traceparent` and `tracestate` in its data (baggage is dropped there). See [ADR 006](./docs/adr/006-opentelemetry-tracing.md).
- Every service carries the same `src/tracing.ts`, which differs only in its default service name. Spans pass through a `RedactingSpanExporter` before they leave the process, so no instrumentation can bypass it. A span whose redaction fails is blanked (dropped only if it cannot even be blanked).

**What the redaction covers.** Each rule says exactly what it replaces. The first group works by structure and does not depend on a list of names; the last one is a pattern scrubber and is best effort.

| Where the value sits | What is replaced | Trust |
|---|---|---|
| `url.full`, `url.original`, `url.path`, `http.url`, `http.target`, `http.request.url`, `url.query`, `http.query`, `url.fragment`, and any other string that has no whitespace, starts with a scheme or a slash, and holds a `?` | Every query value, whatever the name (`name=REDACTED`); a query part with no `=` or with nothing but `=` padding after its first one (`/verify?9f86...`, `?dGVzdA==`) becomes `REDACTED`, while an empty value keeps its name only when it is a short plain word (`q=`, `flag=`, `filter[0]=`: at most 8 characters before any `[...]`, not base64 looking, and only digits or a lowercase word of up to 7 letters inside the brackets), otherwise the whole part becomes `REDACTED`; matrix parameter values (`;jsessionid=A1` becomes `;jsessionid=REDACTED`); the userinfo of `scheme://user:pass@host` (the host part runs to the first `/`; when a `?` or `#` comes before the `@` in it the URL is ambiguous and the whole host part becomes `REDACTED`; a `file:` URL has none); the fragment (`#REDACTED`). The values of `page`, `limit`, `offset`, `per_page`, `page_size`, `pageSize`, `skip`, `take`, `size` (digits only) and `sort`, `order`, `orderBy` (words that start with a letter and hold letters, digits and `_`, joined by `, . : + -`, `%20`, `%2C`, `%3A` or `%2B`; up to 32 characters, at most 2 digits not counting those of the escapes, no run of 8 hex digits) are kept. `http.route` and `url.template` are route templates (`/files/:name?/x`): only an absolute URL inside them gets this rule (a `:` that starts a segment makes a parameter name, as in `/:proto://:host`, not a scheme). Path segments are NOT touched. | Exact for what it covers |
| Header attributes: `http.request.header.*`, `http.response.header.*`, `messaging.header.*`, `rpc.request.header.*`, `rpc.response.header.*`, `rpc.request.metadata.*`, `rpc.response.metadata.*`, `rpc.grpc.*.metadata.*`, `rpc.connect_rpc.*.metadata.*` | Every value, unless the header is on the allowlist: `content-type`, `content-length`, `accept`, `accept-encoding`, `user-agent`, `host`, `x-request-id`, `traceparent`, `tracestate`, `content-encoding`, `cache-control`, `retry-after`. | Exact |
| Any attribute (span, event, link or resource) whose key ends, in its last dot-segment, in `token`, `secret`, `password`, `passwd`, `apikey`, `api_key`, `api-key`, `credential`, `private_key`, `private-key`, `authorization` or `cookie` (`login.password`, `db.query.parameter.token`) | The whole value, of any type; arrays element by element. | Exact |
| `db.statement`, `db.query.text` | Every string literal (`'...'` with `''` escapes, `E'...'`, `$tag$...$tag$` with a Postgres identifier tag such as `$q1$` or `$é$`) and every numeric literal becomes `?`; line and block comments are skipped and kept as text; placeholders (`$1`, `?`, `:name`), identifiers and "quoted" identifiers stay. | Exact for SQL |
| `process.command`, `process.command_args`, `process.command_line` | The executable, the node flag names of the process (`process.execArgv`, without any `=value`) and the script are kept; everything after the script becomes one `REDACTED`. | Exact |
| Free text: span names, event names, `exception.message`, `exception.stacktrace`, the status message, every other string attribute and every string resource attribute | A pattern scrubber, applied to what is left after the rules above, and to at most 32 KB of each string (the rest is cut, back to the last break so no half secret is left, and marked `[TRUNCATED]`). It finds URLs inside the text (and applies the URL rule to each), `Bearer` values and `Basic` values that look like base64, JWTs, fixed secret shapes (AWS access key ids, GitHub tokens, Stripe keys, Slack tokens, PEM and PGP private keys), the whole `Authorization` value whatever its scheme, and `name=value` / `name: value` / `"name":"value"` for a list of credential names (a `::` in text that holds a SQL word is a cast, not a `name: value` pair) and for any name that ends in `token`, `secret`, `password`, `passwd`, `apikey`, `api_key`, `api-key`, `credential`, `private_key` or `private-key` (a prefix of up to 64 characters). | Best effort |

The scrubber errs toward redacting too much: it takes the rest of an `Authorization:` line, an `@` after a `?` or `#` in the host part of a URL makes the whole host part `REDACTED`, and a name such as `mytoken` is redacted. A hidden (percent-encoded) name in text with a `?` replaces everything after the `?`; without a `?` only the match is redacted and the text comes out decoded.

**What is not covered.** Do not put secrets in URL path segments (`/reset/<token>/confirm`), span names or error messages: nothing finds them there. The known limits of the free-text scrubber:

- path segments are kept, in URLs and in free text (`/reset/<token>/confirm`)
- a Redis key or other non-SQL command: only quoted and number-led values are replaced, so `reset:<token>` passes
- a secret in prose (`the password is x`) or under a weak name (`pw=x`, `pin=x`, `secret_value=x`, `tokens=x`)
- a name with more than 64 characters before its credential word
- `code=` in free text is not redacted (it is usually an error code); in a URL query every value is
- an encoded scheme word (`%42earer abc`)
- a literal space or an encoded space inside a credential (`Bearer%20ab%20c123` leaves `c123`)
- a space around the equals sign (`password = x`)
- an unquoted colon value keeps every word after the first (`password: my secret` leaves `secret`)
- a quoted value that holds escaped quotes stops at the first one
- an attribute value that is an object (not a string or an array of strings) is not looked into
- the segments after the third of a JWE
- a SQL double-quoted word is read as an identifier
- SQL comment text is kept (only the free-text rules run on it)
- a SQL block comment does not nest: the first closing mark ends it, so a quote after an inner one can open a literal and what follows it can be left
- free text that holds a SQL word (SELECT, INSERT, UPDATE, DELETE, WHERE or FROM) reads every `::` as a cast, so `password::hunter2` next to one is left
- a backslash does not escape a quote in a plain SQL `'...'` literal
- a dollar-quote tag longer than 64 characters is not recognised
- the userinfo of a URL ends at the first `/` after `scheme://`, so a password with a raw `/` is not found, and a `file:` URL has none
- a URL with a `?` or `#` before the `@` in its host part (`https://h?e=a@b.c`, `https://user:pa?ss@host`) is ambiguous: the whole host part becomes `REDACTED`, host included
- text over 32 KB is cut at a word edge and marked `[TRUNCATED]`: a cut inside a URL (read from the first `://` of the word; it ends at the next quote, `<`, `>` or whitespace after the `/` that ends its authority) goes back to the start of that URL's scheme word; a cut elsewhere in a word keeps the text up to its last `& , ; | ( ) [ ] { }` or quote, or back to where the last URL ended (or the word started) when it has none, so the result can be shorter than 32 KB; text that is already cut is left as it is
- a delimiter encoded twice in front of a scheme word has no test, so treat it as possibly missed

Keep secrets out of those places at the source.

---

## Future Enhancements

1. **GraphQL Federation**: Replace REST with GraphQL gateway
2. **Event Sourcing**: Audit trail with event store (EventStoreDB)
3. **CQRS**: Separate read/write models for tasks
4. **Service Mesh**: Istio for advanced traffic management
5. **Real-time Updates**: WebSockets for live notifications ✅ (`Socket.IO` gateway on Notification Service)
6. **Admin Dashboard**: Separate admin UI for user/task management
7. **Multi-Tenancy**: Tenant isolation at database level
8. **Advanced RBAC**: Fine-grained permissions (Casbin or OPA)

---

## Success Metrics

This demo showcases:
- ✅ Microservices architecture (7 services, clear boundaries)
- ✅ Database per service pattern (4 PostgreSQL instances)
- ✅ API Gateway pattern (centralized routing, circuit breaking)
- ✅ Message-driven architecture (BullMQ + Redis, Kafka, transactional outbox)
- ✅ JWT authentication (stateless, secure)
- ✅ Modern stack (NestJS, Prisma, PostgreSQL)
- ✅ Docker orchestration (19-container local environment)
- ✅ Operational basics (error handling, health checks, Prometheus metrics, OpenTelemetry tracing)
- ✅ CI/CD pipeline (GitHub Actions)

---

**End of Architecture Design**
