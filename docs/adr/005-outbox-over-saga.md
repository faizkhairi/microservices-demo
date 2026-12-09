# 005. Publish events through a transactional outbox, not a saga

Status: Accepted
Date: 2026-12-09

## Context

When a task is created, updated or deleted, the task service must change its
own database and also tell other services: enqueue a job for the worker and
publish an event for search and notifications. These are writes to three
systems (PostgreSQL, Redis, Kafka) that cannot share a transaction. Writing
the database first and publishing afterwards loses the event if the process
stops in between. Publishing first and writing afterwards announces changes
that never happened if the write fails.

The downstream effects here are idempotent or easy to make idempotent
(indexing a document by id, ignoring a notification already recorded). None of
them needs to be undone when a later step fails.

## Decision

Write the change and an `outbox_events` row in the same database transaction.
A relay inside the task service polls the table and handles one row at a
time, each in its own short transaction:

- **Claim.** `SELECT ... FOR UPDATE SKIP LOCKED` takes one due row, so several
  relay instances never take the same row and a slow publish never holds
  locks on other rows.
- **Publish.** The row is delivered to its channel (a Kafka topic or a BullMQ
  queue) under a per-publish timeout, so a hung broker cannot stall the relay.
- **Mark sent.** The row is marked as sent in the same transaction.
- **Backoff.** A row that fails is rescheduled by setting `nextAttemptAt` with
  an exponential delay, capped, and the relay skips it until then. A failing
  row therefore does not delay the rows behind it.
- **Dead letter.** After the maximum number of attempts the row gets `failedAt`
  and is no longer selected. Dead-lettered rows are kept for inspection.
- **Replay.** `npm run outbox:replay` clears `failedAt`, so dead-lettered rows
  are retried by the relay again.
- **Per-task order.** The relay skips a row while an older unsent row for the
  same aggregate (the same task) exists and is not dead-lettered. Events for
  one task therefore leave in order even with several relays, and a
  dead-lettered row stops blocking the rows after it.
- **Retention.** Sent rows older than `OUTBOX_RETENTION_HOURS` (default 168,
  seven days) are purged. Dead-lettered rows are never purged.

Delivery is at-least-once, so consumers must be idempotent:

- Each outbox row has an id that travels with the message as the event id.
- The queue job id is the outbox id, so BullMQ drops a duplicate job.
- The search service indexes by task id, so a replay overwrites the same
  document.
- The notification service stores the event id in a unique column and ignores
  a second delivery.

## Consequences

- A committed task change cannot be lost before it is announced. A failed
  change announces nothing.
- Events are delivered after a short delay (the poll interval), not
  synchronously with the request.
- Consumers see duplicates and must handle them. The relay keeps the order of
  events per task, but a retry after a publish that succeeded without being
  recorded sends the same event again.
- The outbox table is bounded by the retention purge, not by consumption.
  Dead-lettered rows stay until someone replays or deletes them, so they need
  monitoring.

## Known limitations

- **No integration test against a live PostgreSQL in CI.** The behaviour that
  depends on a real database (row claiming under concurrent relays, rollback
  of the business write together with the outbox row, the per-task ordering
  check) is covered with mocked clients only, which cannot demonstrate it.
- **At-least-once delivery.** A row can be published twice, for example when
  the process stops after a successful publish and before the row is marked
  as sent. Consumers must deduplicate, as described above.

## Alternatives

- **Saga (orchestrated or choreographed).** Coordinates a multi-step business
  process with compensating actions. It addresses a problem this system does
  not have, because no step needs to be undone, and it adds a state machine
  to maintain.
- **Dual write with retry in the request.** Simple, but a crash between the
  two writes silently loses or invents events.
- **Change data capture** (for example logical replication into Kafka).
  Removes the polling relay and the delay, but adds a connector and a
  replication slot to operate.
- **Two-phase commit.** Not supported across PostgreSQL, Redis and Kafka in
  practice.
