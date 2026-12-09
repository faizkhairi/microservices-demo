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
A relay inside the task service polls the table, claims a batch with
`SELECT ... FOR UPDATE SKIP LOCKED` so several instances never take the same
rows, delivers each row to its channel (a Kafka topic or a BullMQ queue),
and marks it as sent. A row that fails is retried up to a maximum number of
attempts and then kept for inspection.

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
- Consumers see duplicates and must handle them. An upsert is safe against a
  duplicate but is not safe against events arriving out of order for the same
  task; this decision does not add ordering guarantees across retries.
- The outbox table grows and needs a clean-up policy for sent rows.
- The behaviour that depends on a real database (row claiming under
  concurrent relays, rollback of the business write together with the outbox
  row) needs an integration test against PostgreSQL; unit tests with mocked
  clients cannot demonstrate it.

## Known limitations

- **Poison row.** A row that keeps failing is retried in place, so it delays
  the later rows of its batch until its attempts are used up. The usual
  remedy is a dead-letter step: after the maximum number of attempts, mark
  the row as failed and stop selecting it, so it no longer blocks the rows
  behind it and stays available for inspection and manual replay.
- **Out-of-order events.** Search upserts handle a duplicate event but not an
  older event arriving after a newer one for the same task, which would
  overwrite newer data. The usual remedy is a version or `updatedAt` guard on
  the upsert, so an event older than the stored document is ignored.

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
