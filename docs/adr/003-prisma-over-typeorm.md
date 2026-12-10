# 003. Use Prisma for data access

Status: Accepted
Date: 2026-12-09

## Context

Four services own a PostgreSQL database. They need typed queries, a migration
workflow that can run unattended when a container starts, and a schema that is
easy to read in review.

## Decision

Use Prisma (version 5) in the four database-backed services. Each service
keeps a `prisma/schema.prisma` and a `prisma/migrations` folder. The
container command runs `prisma migrate deploy` before the service starts, and
the image build runs `prisma generate`. Queries that Prisma cannot express,
such as row locking with `FOR UPDATE SKIP LOCKED`, use `$queryRaw` with
parameterised template literals.

## Consequences

- One declarative schema file per service is the source of truth. The client
  types are generated from it, so a renamed column fails the build instead of
  failing at runtime.
- Migrations are plain SQL files that are reviewed in the pull request.
  Changes are written to be additive so a new version of a service can run
  against the previous schema while a rollout is in progress.
- The generated client is part of the build. The production image copies
  `node_modules/.prisma` from the build stage, and a missing `prisma generate`
  shows up as a runtime error, not a compile error.
- The query API is less flexible than a query builder. Features it lacks need
  raw SQL, which loses the generated types for that query.

## Alternatives

- **TypeORM.** Decorator-based entities fit NestJS well and the query builder
  is more flexible. Not chosen because entity classes and a separate
  migration generator give two places to describe the schema, and the
  type-safety of queries is weaker.
- **A query builder such as Knex or Kysely.** More control over SQL, but no
  schema file and more hand-written types.
- **Plain SQL with a driver.** Maximum control, no abstraction to learn, and
  the most boilerplate for a CRUD-heavy demo.
