# Architecture Decision Records

Short records of the decisions that shape this repository: what was decided,
why, and what it costs. Each record has Context, Decision, Consequences and
Alternatives sections, and may add Known limitations.

| # | Decision |
|---|----------|
| [001](./001-microservices-split.md) | Split the system into services with a database each |
| [002](./002-bullmq-alongside-kafka.md) | Use BullMQ for jobs and Kafka for events |
| [003](./003-prisma-over-typeorm.md) | Use Prisma for data access |
| [004](./004-nestjs-over-express.md) | Build the services on NestJS |
| [005](./005-outbox-over-saga.md) | Publish events through a transactional outbox, not a saga |
| [006](./006-opentelemetry-tracing.md) | Trace requests with OpenTelemetry |

A record is not edited once accepted. A later decision that replaces it gets a
new number and the old record's status changes to "Superseded by NNN".
