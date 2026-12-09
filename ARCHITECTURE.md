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
- **Message-driven architecture**: Async processing with BullMQ + Redis
- **JWT authentication**: Each service verifies the user token itself; the queue worker calls the notification service with a service-scoped token
- **Docker orchestration**: Multi-container local development environment
- **Modern stack**: NestJS, Prisma ORM, PostgreSQL, Redis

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
  when at least half of the calls fail once 10 calls have been seen, answers
  503 while open, and probes again after 30 seconds. Downstream calls are
  cancelled after 4.5 seconds, just under the breaker's 5 second timeout.
- CORS configuration
- Health check endpoint (`/health`)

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
  id        String   @id @default(uuid())
  userId    String
  token     String   @unique
  expiresAt DateTime
  createdAt DateTime @default(now())
}
```

**API Endpoints:**
- `POST /auth/register`: Create new user (password → bcrypt hash)
- `POST /auth/login`: Email + password → JWT access token (15min) + refresh token (7d)
- `POST /auth/refresh`: Refresh token → new access token
- `POST /auth/logout`: Invalidate refresh token
- `GET /auth/me`: Get current user from JWT (protected)

**Token Structure:**
```json
{
  "userId": "uuid",
  "email": "user@example.com",
  "iat": 1234567890,
  "exp": 1234568790
}
```

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@auth-db:5432/auth_db
JWT_SECRET=<random string, 32 or more characters>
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
- `GET /users/:id`: Get user profile (protected)
- `PATCH /users/:id`: Update user profile (protected, owner only)
- `GET /users`: List users with pagination (protected, admin only)
- `DELETE /users/:id`: Soft delete user (protected, admin only)

**Authorization:**
- All endpoints require valid JWT token
- Extract `userId` from JWT token
- Owner-only endpoints: `req.user.userId === params.id`

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@user-db:5432/user_db
JWT_SECRET=<random string, 32 or more characters>
```

---

### 4. **Task Service (NestJS)**: Port 4003
**Responsibility:** Task management and business logic

**Tech Stack:**
- NestJS
- Prisma ORM
- PostgreSQL (task_db)
- BullMQ client (publish jobs to queue)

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
```

**API Endpoints:**
- `POST /tasks`: Create task (protected, queues welcome email)
- `GET /tasks`: List user's tasks with filtering/pagination (protected)
- `GET /tasks/:id`: Get task details (protected, owner only)
- `PATCH /tasks/:id`: Update task (protected, owner only)
- `DELETE /tasks/:id`: Delete task (protected, owner only)

**Business Logic:**
- When task is created → publish `task.created` job to BullMQ → Queue Worker sends notification
- When task status → `COMPLETED` → publish `task.completed` job → Queue Worker logs completion

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@task-db:5432/task_db
JWT_SECRET=<random string, 32 or more characters>
REDIS_HOST=redis
REDIS_PORT=6379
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
- `POST /notifications/send`: Create a notification (service callers only: needs a JWT with the `typ: service` claim, which the queue worker signs; a user token gets 403)
- `GET /notifications`: Get user's notifications (protected)
- `PATCH /notifications/:id/read`: Mark as read (protected)
- `DELETE /notifications/:id`: Delete notification (protected)

**Email Templates:**
- `task-created.hbs`: Welcome email when user creates first task
- `task-completed.hbs`: Congratulations email

**Environment Variables:**
```env
DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@notification-db:5432/notification_db
JWT_SECRET=<random string, 32 or more characters>
SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_USER=
SMTP_PASS=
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

Jobs run once: no `attempts` or `backoff` is set, so a job whose notification
call fails is marked failed and not retried (see
[ADR 002](./docs/adr/002-bullmq-alongside-kafka.md)).

**Job Processor:**
```typescript
@Processor('task')
export class TaskProcessor extends WorkerHost {
  async process(job: Job) {
    // task.created and task.completed both end in a call like this, with a
    // short-lived service JWT (typ: 'service') signed with JWT_SECRET in the Authorization header.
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
JWT_SECRET=<random string, 32 or more characters>
```

---

## Infrastructure

### Docker Compose Services

```yaml
services:
  # API Gateway
  api-gateway:
    build: ./services/api-gateway
    ports: ["4000:4000"]
    environment:
      - AUTH_SERVICE_URL=http://auth-service:4001
      - USER_SERVICE_URL=http://user-service:4002
      - TASK_SERVICE_URL=http://task-service:4003
      - NOTIFICATION_SERVICE_URL=http://notification-service:4004

  # Auth Service
  auth-service:
    build: ./services/auth-service
    ports: ["4001:4001"]
    environment:
      - DATABASE_URL=postgresql://postgres:${POSTGRES_PASSWORD}@auth-db:5432/auth_db
      - JWT_SECRET=${JWT_SECRET}
    depends_on:
      - auth-db

  # User Service
  user-service:
    build: ./services/user-service
    ports: ["4002:4002"]
    environment:
      - DATABASE_URL=postgresql://postgres:${POSTGRES_PASSWORD}@user-db:5432/user_db
      - JWT_SECRET=${JWT_SECRET}
    depends_on:
      - user-db

  # Task Service
  task-service:
    build: ./services/task-service
    ports: ["4003:4003"]
    environment:
      - DATABASE_URL=postgresql://postgres:${POSTGRES_PASSWORD}@task-db:5432/task_db
      - JWT_SECRET=${JWT_SECRET}
      - REDIS_HOST=redis
    depends_on:
      - task-db
      - redis

  # Notification Service
  notification-service:
    build: ./services/notification-service
    ports: ["4004:4004"]
    environment:
      - DATABASE_URL=postgresql://postgres:${POSTGRES_PASSWORD}@notification-db:5432/notification_db
      - JWT_SECRET=${JWT_SECRET}
      - SMTP_HOST=mailpit
      - SMTP_PORT=1025
    depends_on:
      - notification-db
      - mailpit

  # Queue Worker
  queue-worker:
    build: ./services/queue-worker
    environment:
      - REDIS_HOST=redis
      - NOTIFICATION_SERVICE_URL=http://notification-service:4004
    depends_on:
      - redis

  # Databases (one per service)
  auth-db:
    image: postgres:16
    environment:
      POSTGRES_DB: auth_db
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - auth-db-data:/var/lib/postgresql/data

  user-db:
    image: postgres:16
    environment:
      POSTGRES_DB: user_db
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - user-db-data:/var/lib/postgresql/data

  task-db:
    image: postgres:16
    environment:
      POSTGRES_DB: task_db
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - task-db-data:/var/lib/postgresql/data

  notification-db:
    image: postgres:16
    environment:
      POSTGRES_DB: notification_db
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - notification-db-data:/var/lib/postgresql/data

  # Redis (message queue)
  redis:
    image: redis:7-alpine
    ports: ["6379:6379"]

  # Mailpit (email testing)
  mailpit:
    image: axllent/mailpit:latest
    ports:
      - "1025:1025"  # SMTP
      - "8025:8025"  # Web UI

volumes:
  auth-db-data:
  user-db-data:
  task-db-data:
  notification-db-data:
```

---

## Repository Structure

```
microservices-demo/
├── services/
│   ├── api-gateway/              # NestJS API Gateway
│   │   ├── src/
│   │   │   ├── app.module.ts
│   │   │   ├── main.ts
│   │   │   ├── health/
│   │   │   │   ├── health.controller.ts
│   │   │   │   └── health.module.ts
│   │   │   └── proxy/
│   │   │       ├── circuit-breaker.service.ts
│   │   │       ├── proxy.controller.ts
│   │   │       └── proxy.module.ts
│   │   ├── Dockerfile
│   │   └── package.json
│   │
│   ├── auth-service/             # Authentication
│   │   ├── src/
│   │   │   ├── app.module.ts
│   │   │   ├── auth/
│   │   │   │   ├── auth.controller.ts
│   │   │   │   ├── auth.service.ts
│   │   │   │   └── dto/
│   │   │   ├── users/
│   │   │   │   └── users.service.ts
│   │   │   └── prisma/
│   │   │       └── prisma.service.ts
│   │   ├── prisma/
│   │   │   └── schema.prisma
│   │   ├── Dockerfile
│   │   └── package.json
│   │
│   ├── user-service/             # User profiles
│   │   ├── src/
│   │   │   ├── app.module.ts
│   │   │   ├── users/
│   │   │   │   ├── users.controller.ts
│   │   │   │   ├── users.service.ts
│   │   │   │   └── dto/
│   │   │   └── prisma/
│   │   ├── prisma/schema.prisma
│   │   ├── Dockerfile
│   │   └── package.json
│   │
│   ├── task-service/             # Task management
│   │   ├── src/
│   │   │   ├── app.module.ts
│   │   │   ├── tasks/
│   │   │   │   ├── tasks.controller.ts
│   │   │   │   ├── tasks.service.ts
│   │   │   │   └── dto/
│   │   │   ├── queue/
│   │   │   │   └── task-queue.service.ts
│   │   │   └── prisma/
│   │   ├── prisma/schema.prisma
│   │   ├── Dockerfile
│   │   └── package.json
│   │
│   ├── notification-service/     # Notifications + Email
│   │   ├── src/
│   │   │   ├── app.module.ts
│   │   │   ├── notifications/
│   │   │   │   ├── notifications.controller.ts
│   │   │   │   ├── notifications.service.ts
│   │   │   │   └── dto/
│   │   │   ├── email/
│   │   │   │   ├── email.service.ts
│   │   │   │   └── templates/  # Handlebars templates
│   │   │   └── prisma/
│   │   ├── prisma/schema.prisma
│   │   ├── Dockerfile
│   │   └── package.json
│   │
│   └── queue-worker/             # BullMQ background worker
│       ├── src/
│       │   ├── app.module.ts
│       │   ├── processors/
│       │   │   ├── task.processor.ts
│       │   │   └── email.processor.ts
│       │   └── config/
│       │       └── bull.config.ts
│       ├── Dockerfile
│       └── package.json
│
├── docker-compose.yml            # Full stack orchestration
├── .env.example
├── README.md
├── ARCHITECTURE.md               # This file
└── .github/
    └── workflows/
        └── ci.yml                # Build all services
```

---

## Technology Choices

| Layer | Technology | Why |
|-------|-----------|-----|
| **Backend** | NestJS | Enterprise-grade Node.js framework, TypeScript-first, modular architecture |
| **Database** | PostgreSQL 16 | Relational DB, one per service (microservices pattern) |
| **ORM** | Prisma | Type-safe, auto-migrations, consistent with boilerplates |
| **Message Queue** | BullMQ + Redis | Industry-standard job queue for Node.js, used in production projects |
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
2. POST /auth/register → API Gateway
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
2. POST /tasks → API Gateway
   ↓
3. API Gateway:
   - Forwards the Authorization header
   - Proxies → Task Service
   ↓
4. Task Service:
   - Validates the JWT and extracts userId from it
   - Creates task in task_db
   - Publishes "task.created" job to BullMQ
   - Returns the task to the client
   ↓
5. Queue Worker (background):
   - Picks up "task.created" job from Redis
   - Calls Notification Service via HTTP
   ↓
6. Notification Service:
   - Creates in-app notification in notification_db
   - Sends email via Nodemailer → Mailpit
```

### 3. Get User Profile Flow
```
1. Client requests a profile
   ↓
2. GET /users/:id → API Gateway (with JWT in Authorization header)
   ↓
3. API Gateway:
   - Forwards the Authorization header
   - Proxies → User Service
   ↓
4. User Service:
   - Validates the JWT
   - Verifies ownership (JWT userId === params.id)
   - Queries user_db
   - Returns profile data
   ↓
5. Client renders the profile
```

---

## Security Considerations

### Authentication
- **JWT tokens** with 15-minute expiration
- **Refresh tokens** stored in auth_db with 7-day expiration
- **Bcrypt** password hashing (salt rounds: 10)
- **Token validation** in each service that has protected routes, with the shared secret (the gateway does not validate tokens)

### Authorization
- **Owner-only access** for user profiles and tasks (JWT userId check)
- **Admin role** for user listing endpoint (future enhancement)

### Inter-Service Communication
- **JWT propagation** from API Gateway to downstream services
- Services validate JWT independently (shared secret)
- **Service-to-service auth:** the queue worker has no user token, so it signs a short-lived JWT with the shared secret and a `typ: service` claim for its calls to the notification service. auth-service never issues that claim, and the notification service rejects user tokens on the send route with 403

### Rate Limiting
- Not implemented at the gateway; a throttler would be the usual addition
- Brute-force protection on the login endpoint would need it

### CORS
- Allowed origin set with `CORS_ORIGIN` at the API Gateway (default `http://localhost:3000`)
- Credentials allowed for cookie-based sessions (future enhancement)

---

## Deployment Strategy

### Development (Local)
```bash
docker compose up
```
- All 7 services + 4 databases + Redis + Mailpit
- API Gateway: http://localhost:4000
- Mailpit UI: http://localhost:8025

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
- Not yet in the repository: database integration tests (for example with Testcontainers)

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
- `/health` endpoint on every service
- Docker Compose health checks
- Kubernetes liveness/readiness probes

### Tracing
- OpenTelemetry distributed tracing, enabled by setting `OTEL_EXPORTER_OTLP_ENDPOINT` (decision recorded in [ADR 006](./docs/adr/006-opentelemetry-tracing.md))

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
- ✅ Message-driven architecture (BullMQ + Redis)
- ✅ JWT authentication (stateless, secure)
- ✅ Modern stack (NestJS, Prisma, PostgreSQL)
- ✅ Docker orchestration (12-container local environment)
- ✅ Operational basics (error handling, health checks, Prometheus metrics)
- ✅ CI/CD pipeline (GitHub Actions)

**Comparison to production work:**
- Production: 7 services, 9 external integrations
- Demo: 7 services, internal-only (no external dependencies)
- Both: Message queue (BullMQ), multi-DB, Docker, CI/CD on AWS

---

## Timeline Estimate

| Phase | Tasks | Effort |
|-------|-------|--------|
| **Phase 1** | Project setup, monorepo structure, Docker Compose base | 1 hour |
| **Phase 2** | Auth Service (JWT + Prisma + endpoints) | 2 hours |
| **Phase 3** | User Service (CRUD + auth integration) | 1.5 hours |
| **Phase 4** | Task Service (CRUD + BullMQ integration) | 2 hours |
| **Phase 5** | Notification Service (email + Nodemailer) | 1.5 hours |
| **Phase 6** | Queue Worker (BullMQ processors) | 1 hour |
| **Phase 7** | API Gateway (routing + circuit breaking) | 2 hours |
| **Phase 8** | Integration testing + documentation | 1.5 hours |
| **Phase 9** | GitHub Actions CI + README + deployment guide | 1 hour |
| **TOTAL** | | **13-14 hours** |

---

## Next Steps

1. Create GitHub repository: `faizkhairi/microservices-demo`
2. Initialize monorepo structure
3. Implement services in order: Auth → User → Task → Notification → Queue Worker → API Gateway
4. Add Docker Compose for local development
5. Add GitHub Actions CI/CD
6. Write comprehensive README + deployment guide
7. Set as public repository with topics: `microservices`, `nestjs`, `docker`, `postgresql`, `bullmq`

**End of Architecture Design**
