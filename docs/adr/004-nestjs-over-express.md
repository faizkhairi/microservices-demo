# 004. Build the services on NestJS

Status: Accepted
Date: 2026-12-09

## Context

Seven services need the same ingredients: HTTP controllers, request
validation, dependency injection for testability, Kafka and queue consumers,
health checks and metrics. Consistency between services matters because one
engineer is expected to move between them.

## Decision

Build every service on NestJS 10 with TypeScript. Controllers, providers and
modules follow the framework's conventions. The HTTP services that accept request
bodies (auth, notification, task and user) validate them with `class-validator`
through a global `ValidationPipe`. Unit tests use Jest with the NestJS testing
module, and providers are replaced with mocks at the module boundary.

## Consequences

- Every service has the same layout (modules, controllers, providers), so a
  new service is quick to read.
- Dependency injection makes the unit tests straightforward: Prisma, Kafka
  and queue clients are replaced with mocks without patching modules.
- Cross-cutting concerns (guards, middleware, pipes) have a defined place.
  The notification service's `service-jwt` guard and the gateway's metrics
  middleware are examples. The metrics are middleware, not an interceptor,
  because an interceptor only runs once a handler has matched and would miss
  the 404 for an unknown path.
- NestJS is still Express underneath here, so Express behaviour leaks
  through. For example, wildcard route syntax in a controller is handled by
  the Express version's path matcher, not by NestJS, and has to be tested
  with a real HTTP request.
- The framework adds startup time and a larger dependency tree than a plain
  Express service. Decorators and reflection also make the code harder to
  follow for engineers who do not know the framework.

## Alternatives

- **Plain Express.** Smaller and more familiar. Every service would need its
  own structure for validation, wiring and testing, and the services would
  drift apart over time.
- **Fastify.** Faster per request, and NestJS can use it as its HTTP adapter.
  Not needed for the load this demo handles.
- **A different language per service.** Would show polyglot operation, but
  it multiplies the tooling and removes the shared conventions this
  repository is trying to show.
