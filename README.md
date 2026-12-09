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
Notification and Search consume.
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

# Start all services with Docker Compose
docker compose up --build

# Services will be available at:
# - API Gateway: http://localhost:4000
# - Mailpit UI: http://localhost:8025 (email testing)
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
- **Docker Compose**: Multi-container orchestration (17 containers)
- **Kubernetes + Helm**: Production deployment manifests and chart
- **Prometheus + Grafana**: Metrics scraping and dashboards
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
- ✅ **BullMQ + Redis**: Async job processing; jobs run once, no retry or dead-letter queue is configured (see ADR 002)
- ✅ **Kafka event bus**: `task.created` / `task.updated` / `task.deleted` topic consumed by Notification and Search services independently
- ✅ **Real-time notifications**: Socket.IO WebSocket gateway pushes in-app alerts on Kafka events
- ✅ **Decoupled services**: Task Service publishes events; it never calls Notification or Search directly

### Search & Caching
- ✅ **Elasticsearch full-text search**: Search Service indexes tasks via Kafka consumer, exposes `GET /search?q=` on port 4005 directly (not routed through the gateway)
- ✅ **Redis cache-aside**: User profile reads (60s TTL) and task list reads (30s TTL), invalidated on write

### Resilience
- ✅ **Circuit breaker (opossum)**: API Gateway trips a per-service circuit when a service is unreachable, times out or answers 502/503/504 (at least half of the calls failing once 10 have been seen); other statuses, 500 included, pass through and do not count. Exposes `GET /health/circuit`
- ✅ **Health checks**: Every service has a `/health` endpoint

### Security
- ✅ **JWT authentication**: Stateless auth with 15-minute access tokens
- ✅ **Refresh tokens**: 7-day expiration for secure re-authentication
- ✅ **Bcrypt password hashing**: Industry-standard (salt rounds: 10)
- ✅ **Owner-only access**: Users can only access their own data

### Observability
- ✅ **Prometheus metrics**: `/metrics` endpoint on API Gateway in Prometheus format; Prometheus scrapes only that service
- ✅ **Grafana dashboards**: Auto-provisioned datasource + dashboard on container start
- ✅ **Service-scoped logging**: NestJS `Logger` or console output to stdout; no structured logging library

### DevOps
- ✅ **Docker Compose**: One-command local environment (17 containers)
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

**Option 1: Docker Compose on VPS**
```bash
# On server (Ubuntu/Debian)
docker compose -f docker-compose.prod.yml up -d

# Services use production environment variables
# PostgreSQL, Redis, and services run in containers
```

**Option 2: Kubernetes (EKS/GKE/AKS)**
```bash
# Dry-run validation (no cluster required; -R walks the subfolders)
kubectl apply --dry-run=client -R -f k8s/

# Deploy to a real cluster. JWT_SECRET (32 characters or more) is required:
# auth, user, task and notification services refuse to start without it.
# Copy k8s/secrets/app-secrets.yaml.example to k8s/secrets/app-secrets.yaml,
# set JWT_SECRET and the database URLs, and apply it before the deployments.
# Order: namespace first, then the Secret and ConfigMap the pods read, then the rest.
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/secrets/app-secrets.yaml
kubectl apply -f k8s/configmaps/
kubectl apply -R -f k8s/

# Or via Helm: secrets.jwtSecret and the four secrets.*DatabaseUrl values have
# no default, and rendering fails until they are set (keep them in a values file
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
2. POST /auth/register → API Gateway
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
2. POST /tasks → API Gateway (forwards the Authorization header; the Task Service validates it)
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
1. Client opens a Socket.IO connection to Notification Service
   - Namespace: /notifications
   - Auth: JWT in handshake auth.token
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
| **NestJS** | Enterprise-grade, TypeScript-first, modular architecture |
| **PostgreSQL** | ACID compliance, one DB per service |
| **Prisma** | Type-safe ORM, auto-migrations, excellent DX |
| **BullMQ** | Industry-standard Node.js job queue, Redis-backed |
| **Docker** | Consistent environments, easy orchestration |

---

## 🎯 What This Demonstrates

✅ **Microservices expertise**: Service decomposition, API Gateway, database per service
✅ **Message-driven architecture**: BullMQ job queues + Kafka event streaming for async processing
✅ **Search & caching**: Elasticsearch full-text search, Redis cache-aside with invalidation
✅ **Resilience patterns**: Circuit breaker (opossum) to prevent cascading failures
✅ **Observability**: Prometheus metrics + Grafana dashboards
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
failure paths), api-gateway's circuit breaker (open/fallback/half-open recovery),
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
- Secrets management: the JWT secret, database and Grafana passwords and SMTP
  config are read from plain environment variables. The services and compose
  refuse to start without `JWT_SECRET` (32 characters or more),
  `POSTGRES_PASSWORD` and `GRAFANA_ADMIN_PASSWORD`, and publish datastores on
  127.0.0.1 only. There is no vault/KMS integration.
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
