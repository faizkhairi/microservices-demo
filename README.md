# Microservices Demo

![CI](https://github.com/faizkhairi/microservices-demo/actions/workflows/ci.yml/badge.svg)

**Reference implementation of microservices patterns** demonstrating enterprise architecture concepts with **Nuxt 4 + NestJS**.

Built by [Faiz Khairi](https://github.com/faizkhairi) to showcase scalable system design, message-driven architecture, and modern DevOps practices.

---

## 🏗️ Architecture

**8-Service Microservices Platform:**

```
Frontend (Nuxt 4)
       ↓
API Gateway (NestJS) — Routing, Auth, Rate Limiting, Circuit Breaker
       ↓
    ┌──┴──┬──────┬──────────┬──────────┬──────────┐
    ↓     ↓      ↓          ↓          ↓          ↓
  Auth  User   Task   Notification  Search   Queue Worker
  :4001 :4002  :4003     :4004      :4005    (Background)
    ↓     ↓      ↓    ↑ Kafka ↑       ↑
  Auth  User   Task   ──────────────────
   DB    DB     DB    Kafka Event Bus
                    (task.created / updated / deleted)
```

### Services

| Service | Port | Responsibility |
|---------|------|----------------|
| **API Gateway** | 4000 | Entry point, JWT validation, rate limiting, circuit breaker |
| **Auth Service** | 4001 | JWT authentication, refresh tokens, bcrypt password hashing |
| **User Service** | 4002 | User profiles with Redis cache-aside (60s TTL) |
| **Task Service** | 4003 | Task CRUD + BullMQ queue + Kafka event publishing |
| **Notification Service** | 4004 | Email + in-app notifications, Kafka consumer, **WebSocket push** (Socket.IO) |
| **Search Service** | 4005 | Elasticsearch full-text search (Kafka consumer) |
| **Queue Worker** | — | BullMQ background job processor |

Every published port is bound to `127.0.0.1`. The Search Service is unauthenticated (it takes `userId` from the query string), so it is for local use only and must not be exposed beyond loopback.

### Infrastructure

| Component | Purpose |
|-----------|---------|
| **4x PostgreSQL 16** | One database per service (microservices pattern) |
| **Redis 7** | BullMQ job queue + cache-aside reads |
| **Kafka + Zookeeper** | Event streaming bus (`task.events` topic) |
| **Elasticsearch 8** | Full-text search index, synced via Kafka |
| **Prometheus + Grafana** | Metrics scraping and dashboards |
| **Mailpit** | Email testing in development |
| **Docker Compose** | Orchestrating 17 containers |
| **Kubernetes manifests** | Production deployment (`k8s/` + Helm chart) |

---

## 🚀 Quick Start

### Prerequisites

- [Docker](https://www.docker.com/get-started) 20.10+
- [Docker Compose](https://docs.docker.com/compose/install/) 2.0+
- [Node.js](https://nodejs.org/) 20+ (for local development)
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
# - Frontend: http://localhost:3000
# - API Gateway: http://localhost:4000
# - Mailpit UI: http://localhost:8025 (email testing)
```

**First-time setup:** Docker will build all 7 services + databases. This takes ~5-10 minutes.

---

## 📦 Tech Stack

### Frontend
- **Nuxt 4** — Vue 3 SSR framework
- **Shadcn-vue** — Copy-paste UI components
- **Tailwind CSS** — Utility-first styling
- **Pinia** — State management
- **Axios** — HTTP client with JWT interceptor

### Backend
- **NestJS** — Enterprise Node.js framework
- **Prisma ORM** — Type-safe database client
- **PostgreSQL 16**: Relational database, one instance per service
- **Passport + JWT** — Authentication strategy
- **BullMQ + Redis** — Job queue for async processing
- **Kafka (KafkaJS)** — Event streaming bus between services
- **Elasticsearch** — Full-text search indexing
- **opossum** — Circuit breaker for downstream call resilience
- **Nodemailer** — SMTP email sending

### DevOps & Observability
- **Docker** — Containerization
- **Docker Compose** — Multi-container orchestration (17 containers)
- **Kubernetes + Helm** — Production deployment manifests and chart
- **Prometheus + Grafana** — Metrics scraping and dashboards
- **GitHub Actions** — CI/CD pipeline
- **Mailpit** — Email testing (catches all emails in dev)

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

# Frontend
cd frontend
npm install
npm run dev  # Runs on port 3000
```

### Database Migrations

**Docker Compose:** migrations run automatically on container start (`prisma migrate deploy` in each service Dockerfile). A fresh `docker compose up --build` applies all schemas with no manual steps.

For **local development** (services run on host, databases in Docker):

```bash
# Use the POSTGRES_PASSWORD value from your .env (databases listen on 127.0.0.1 only)
export POSTGRES_PASSWORD=<value from .env>

# Auth Service
cd services/auth-service && npm install
DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@localhost:5432/auth_db" npx prisma migrate dev

# User Service
cd services/user-service && npm install
DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@localhost:5433/user_db" npx prisma migrate dev

# Task Service
cd services/task-service && npm install
DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@localhost:5434/task_db" npx prisma migrate dev

# Notification Service
cd services/notification-service && npm install
DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@localhost:5435/notification_db" npx prisma migrate dev
```

---

## 🧪 Testing

```bash
# Run all tests
npm test

# Run tests for specific service
cd services/auth-service
npm test

# E2E tests (Playwright)
cd frontend
npm run test:e2e
```

---

## 📖 Documentation

- [Architecture Design](./ARCHITECTURE.md) — Detailed system design
- [API Gateway](./services/api-gateway/README.md) — Routing, auth, circuit breaker
- [Auth Service](./services/auth-service/README.md) — JWT authentication
- [User Service](./services/user-service/README.md) — Profile management + Redis cache
- [Task Service](./services/task-service/README.md) — Task CRUD + BullMQ + Kafka events
- [Notification Service](./services/notification-service/README.md) — Email + in-app + Kafka consumer
- [Search Service](./services/search-service/README.md) — Elasticsearch full-text search
- [Queue Worker](./services/queue-worker/README.md) — Background jobs

---

## 🔑 Key Features

### Microservices Architecture
- ✅ **Database per service** — Each service owns its data (no shared DB)
- ✅ **API Gateway pattern** — Centralized routing, auth, rate limiting, circuit breaking
- ✅ **Service decomposition** — Clear domain boundaries (auth, users, tasks, notifications, search)

### Message-Driven Architecture
- ✅ **BullMQ + Redis** — Async job processing with retry/DLQ semantics
- ✅ **Kafka event bus** — `task.created` / `task.updated` / `task.deleted` topic consumed by Notification and Search services independently
- ✅ **Real-time notifications** — Socket.IO WebSocket gateway pushes in-app alerts on Kafka events
- ✅ **Decoupled services** — Task Service publishes events; it never calls Notification or Search directly

### Search & Caching
- ✅ **Elasticsearch full-text search** — Search Service indexes tasks via Kafka consumer, exposes `GET /search?q=`
- ✅ **Redis cache-aside** — User profile reads (60s TTL) and task list reads (30s TTL), invalidated on write

### Resilience
- ✅ **Circuit breaker (opossum)** — API Gateway trips per-downstream-service circuits on repeated failures, exposes `GET /health/circuit`
- ✅ **Health checks** — Every service has a `/health` endpoint

### Security
- ✅ **JWT authentication** — Stateless auth with 15-minute access tokens
- ✅ **Refresh tokens** — 7-day expiration for secure re-authentication
- ✅ **Refresh rotation**: Each refresh token works once. A token with a valid signature but no stored row gets a 401 and a warning with the user id, and nothing else is revoked. The cause is unknown: it could be a logout, a double submit or a replay
- ✅ **Bcrypt password hashing** — Industry-standard (salt rounds: 10)
- ✅ **Rate limiting** — 100 req/min per IP at API Gateway
- ✅ **Owner-only access** — Users can only access their own data

### Observability
- ✅ **Prometheus metrics** — `/metrics` endpoint on API Gateway (request rate, latency histograms)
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
- ✅ **Grafana dashboards** — Auto-provisioned datasource + dashboard on container start
- ✅ **Structured logging** — Correlation-friendly service-scoped loggers

### DevOps
- ✅ **Docker Compose** — One-command local environment (17 containers)
- ✅ **Kubernetes manifests** — Deployments, Services, ConfigMap, Secret template, Ingress, HPA in `k8s/`
- ✅ **Helm chart** — Templated multi-service deploy in `helm/microservices-demo/`
- ✅ **CI/CD pipeline** — GitHub Actions builds all services

---

## 🌐 Deployment

### Local Development
```bash
docker compose up
```

### Staging/Production

**Option 1: Docker Compose on VPS**
```bash
# On server (Ubuntu/Debian)
docker compose -f docker-compose.prod.yml up -d

# Services use production environment variables
# PostgreSQL, Redis, and services run in containers
```

**Option 2: Kubernetes (EKS/GKE/AKS)**
```bash
# Dry-run validation (no cluster required)
kubectl apply --dry-run=client -f k8s/

# Deploy to a real cluster
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/

# Or via Helm
helm lint helm/microservices-demo/
helm install microservices-demo helm/microservices-demo/ -n microservices-demo --create-namespace

# Each service runs as a separate Deployment + Service
# HPA autoscales api-gateway on CPU/memory (70%/80% thresholds)
# RDS for PostgreSQL, ElastiCache for Redis in production
```

**Frontend Deployment:**
- Netlify (recommended) — Nuxt SSR with Nitro
- Vercel — Alternative for Next.js-like SSR
- Self-hosted with Nginx

---

## 📊 Data Flow Examples

### User Registration
```
1. User submits form (frontend)
   ↓
2. POST /auth/register → API Gateway
   ↓
3. API Gateway → Auth Service
   ↓
4. Auth Service creates user in auth_db
   ↓
5. Returns success → frontend redirects to login
```

### Create Task (with async notification)
```
1. User creates task (frontend)
   ↓
2. POST /tasks → API Gateway (validates JWT)
   ↓
3. API Gateway → Task Service
   ↓
4. Task Service:
   - Saves task to task_db
   - Publishes "task.created" job to BullMQ
   ↓
5. Queue Worker (background):
   - Picks up job from Redis
   - Calls Notification Service
   ↓
6. Notification Service:
   - Saves notification to notification_db
   - Publishes live update via Socket.IO (`/notifications` namespace)
   - Sends email via Mailpit (when email channel is used)
```

### Real-time notification stream
```
1. Frontend opens Socket.IO connection to Notification Service
   - Namespace: /notifications
   - Auth: JWT in handshake auth.token (or the Authorization header); a token in
     the query string is rejected
   ↓
2. Server joins socket to room user:{userId}
   ↓
3. When Kafka emits task.created / task.updated / task.deleted
   - Notification Service persists in-app notification
   - Same payload is pushed to connected clients in that user room
```

Try it locally with `examples/websocket-client.html`.

---

## 🧰 Why This Stack?

| Technology | Reason |
|-----------|--------|
| **Nuxt 4** | SSR + Vue 3, matches boilerplate |
| **NestJS** | Enterprise-grade, TypeScript-first, modular architecture |
| **PostgreSQL** | ACID compliance, one DB per service |
| **Prisma** | Type-safe ORM, auto-migrations, excellent DX |
| **BullMQ** | Industry-standard Node.js job queue, Redis-backed |
| **Docker** | Consistent environments, easy orchestration |

---

## 🎯 What This Demonstrates

✅ **Microservices expertise** — Service decomposition, API Gateway, database per service
✅ **Message-driven architecture** — BullMQ job queues + Kafka event streaming for async processing
✅ **Search & caching** — Elasticsearch full-text search, Redis cache-aside with invalidation
✅ **Resilience patterns** — Circuit breaker (opossum) to prevent cascading failures
✅ **Observability** — Prometheus metrics + Grafana dashboards
✅ **Modern stack mastery** — Nuxt 4, NestJS, Prisma, PostgreSQL, Redis, Kafka, Elasticsearch
✅ **DevOps capabilities** — Docker Compose, Kubernetes manifests, Helm chart
✅ **Enterprise patterns** — JWT auth, rate limiting, structured logging
✅ **Scalability** — Each service can scale independently, HPA-driven autoscaling

---

## 🔍 Scope and Limitations

This repository is a learning/reference project: it demonstrates microservices
patterns end to end, but it has not been hardened the way a real production
deployment would need to be. Treat it as a study of the patterns, not a
turnkey production system.

**What is tested:** Jest unit tests cover the security- and correctness-sensitive
logic in each service: auth-service (password hashing, JWT issue/verify, login
failure paths), api-gateway's circuit breaker (open/fallback/half-open recovery),
task-service, user-service, and notification-service CRUD with ownership checks,
queue-worker's job dispatch and retry semantics, and search-service's query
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
  verifies user tokens cannot mint service tokens. There is no vault/KMS
  integration.
- Refresh token reuse is not detected or contained. A refresh token with no
  stored row is logged, cause unknown (a logout, a double submit or a
  replay look the same). There is no token family, so if a thief rotates a
  stolen refresh token before the owner does, the thief holds a valid chain
  until it expires or is logged out, and the owner's later attempt only
  produces a 401 and a warning.
  Revoking the whole family on reuse (the OAuth 2.0 Security BCP approach)
  needs a `familyId` or `rotatedFromId` column on the refresh token table.
  That schema change is pending a decision and is not done.
- No multi-node deployment testing: the Kubernetes manifests and Helm chart
  are provided and dry-run validated, but have not been exercised against a
  real multi-node cluster under load.
- No load/chaos testing of the circuit breaker, retry, or cache-invalidation
  paths beyond the unit tests listed above.
- No end-to-end test suite exercising the full request path across services
  (frontend E2E tests cover a subset of user flows only).

---

## 📝 License

MIT License — See [LICENSE](./LICENSE) for details.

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
