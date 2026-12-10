# 005. Publish events through a transactional outbox, not a saga

Status: Accepted
Date: 2026-12-09

## Context

When a task is created, updated or deleted, the task service must change its
own database and also tell other services: enqueue a job for the worker and
publish an event for search and for the edit and delete notifications. These
are writes to three systems (PostgreSQL, Redis, Kafka) that cannot share a
transaction. Writing
the database first and publishing afterwards loses the event if the process
stops in between. Publishing first and writing afterwards announces changes
that never happened if the write fails.

The downstream effects here are idempotent or can be made idempotent (a search
document is written under a version, a notification is stored once per event
id). None of them needs to be undone when a later step fails.

## Decision

Write the change and its `outbox_events` rows in the same database
transaction, one row per destination: a create writes a BullMQ `task.created`
row and a Kafka `task.created` row, an update writes a Kafka `task.updated`
row (plus a BullMQ `task.completed` row when the task first becomes
completed), a delete writes a Kafka `task.deleted` row. Separate rows mean a
failing queue cannot cause the Kafka event to be sent again, or the reverse.

A relay inside the task service polls the table about once a second
(`OUTBOX_POLL_INTERVAL_MS`) and handles one row at a time, each in its own
short transaction:

- **Claim.** `SELECT ... FOR UPDATE SKIP LOCKED` takes one due row, so several
  relay instances never take the same row and a slow publish never holds
  locks on other rows.
- **Publish.** The row is delivered to its channel (a Kafka topic or a BullMQ
  queue) under a per-publish timeout (5 s by default), so a hung broker cannot
  stall the relay.
- **Mark sent.** The row is marked as sent in the same transaction.
- **Backoff.** A row that fails is rescheduled by setting `nextAttemptAt` with
  an exponential delay (1 s base, doubling, capped at 300 s), and the relay
  skips it until then. A failing row therefore does not delay the rows of
  other tasks.
- **Dead letter.** After 24 attempts (about 78 minutes of backoff with the
  defaults) the row gets `failedAt` and is no longer selected.
  Dead-lettered rows are kept for inspection and are never purged.
- **Per-task order.** Rows are ordered by `seq`, a bigint taken from a sequence
  when the row is inserted. The writer holds the task row lock by then, so the
  `seq` values of one task follow commit order, which `createdAt` (the
  transaction start time) does not. The relay skips a row while an earlier
  row (lower `seq`) of the same task and channel is still pending. A
  dead-lettered row stops blocking the rows after it.
- **Replay.** `node dist/outbox/outbox-replay.js <row id>` (or `--all`; from a
  checkout `npm run outbox:replay -- <row id>`) clears `failedAt`, `attempts`
  and `nextAttemptAt`, so the relay treats the row as new. Replay refuses a
  Kafka row when a later row of the same task was already sent, because
  consumers are idempotent but not order-safe; `--force` overrides the
  refusal. The README ("Outbox operations") lists the checks and their limits.
- **Retention.** Sent rows older than `OUTBOX_RETENTION_HOURS` (default 168,
  seven days) are purged.

`seq` is also a number inside every Kafka event. It is exact up to 2^53-1; a
larger value fails the publish instead of being rounded. The migration starts
the sequence above 1000000000 so that it is higher than the internal version
of any search document indexed before versioning existed.

Delivery is at-least-once, so consumers must be idempotent:

- Each outbox row has an id that travels with the message as the event id
  (the `eventId` field and the `event-id` header).
- The queue job id is the outbox id, so BullMQ drops a duplicate job while it
  still holds the original. No `removeOnComplete` or `removeOnFail` is set;
  setting one would let a replay enqueue a duplicate.
- The notification service's Kafka consumer stores the event id in a unique
  column (`sourceEventId`) and ignores a second delivery. The
  `/notifications/send` route the queue worker calls dedupes the same way: the
  worker sends `queue:<job id>` as `eventId` for a job whose id is an outbox
  row id, which is what makes the BullMQ retries safe (see ADR 002).
- The search service writes with Elasticsearch external versioning
  (`version = seq`). A late or repeated copy has a version that is not higher,
  gets a 409 `version_conflict`, and the consumer treats that as success. A
  delete leaves a tombstone for `index.gc_deletes` (60 s by default), so a
  late `task.created` cannot resurrect a deleted task.

The Kafka producer is idempotent with one request in flight and 5 retries. That
orders sends that are queued on one producer, but it cannot order a send the
relay gave up on and that is waiting to retry: its retry can land after later
events of the same task, within about ten seconds. A producer on another
replica is not ordered against it at all. The consumer-side versioning above is
what closes that gap.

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
- Task-service replicas must all send `seq` before the guarantee holds. An
  older replica that publishes without `seq` makes search-service write
  unversioned, which bumps the stored version by one, so the next event of
  that task can be rejected as stale until a later event with a higher `seq`
  arrives. Events published before `seq` existed take the same unversioned
  path.

## Known limitations

- **No integration test against a live PostgreSQL in CI.** The behaviour that
  depends on a real database (row claiming under concurrent relays, rollback
  of the business write together with the outbox row, the per-task ordering
  check, the replay locking) is covered with mocked clients only, which
  cannot demonstrate it. The Elasticsearch tombstone and 409 behaviour is as
  documented by Elasticsearch and has not been run against a live cluster.
- **At-least-once delivery.** A row can be published twice, for example when
  the process stops after a successful publish and before the row is marked
  as sent. Consumers must deduplicate, as described above.
- **Late copies after 60 s.** A late copy that arrives more than 60 s after a
  delete is not caught, because the tombstone is gone.
- **Replay can reorder.** A dead row that is re-queued and dies again no longer
  holds back later rows of its task that were already re-queued, so they can
  be published ahead of it. Replay also has a window between its lock read and
  its update in which the relay can claim a later row. The README describes
  the safe way to replay.
- **No consumer-side dead letter.** The search service retries an index write
  when a retry can help (429, 5xx, a closed or missing index) and drops one
  that can never succeed, logging it at error. A dropped event stays in the
  Kafka log only. A credentials fault (401, 403) is retried, so it stalls the
  partition until someone fixes it.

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
