# 002. Use BullMQ for jobs and Kafka for events

Status: Accepted
Date: 2026-12-09

## Context

Two different kinds of message leave the task service when a task changes:

- A **job**: a unit of work that one worker must carry out and may need to
  retry, for example delivering a notification.
- An **event**: a statement that something happened, which any number of
  services may react to, for example indexing the task for search or recording
  a task change for search indexing.

Jobs need a single consumer, visibility into failed work and, in a real
deployment, retries with backoff. Events need fan-out to independent consumers, a durable log and the
ability for a new consumer to catch up.

## Decision

Use BullMQ (on the Redis instance the stack already runs for caching) for jobs
and Kafka for events. The task service enqueues `task.created` and
`task.completed` jobs for the queue worker, and publishes `task.created`,
`task.updated` and `task.deleted` events. The search service consumes all
three in its own consumer group; the notification service consumes
`task.updated` and `task.deleted`.

Each task change notifies the user once. The queue worker owns the create and
completion notifications, because it is the delivery path with retries. The
Kafka consumer owns the edit and delete notifications. The `task.updated`
event carries `becameCompleted`, and the consumer skips an update where it is
true, because the `task.completed` job delivers that notification. An event
without the flag (from an older producer) is treated as an ordinary edit.

## Consequences

- Each mechanism is used for what it does well: BullMQ offers per-job
  retries with backoff and a deterministic `jobId` for deduplication; Kafka
  gives fan-out and per-key ordering (events are keyed by task id).
- Jobs are retried. Each job is added with `attempts: 8` and an exponential
  `backoff` with a 2 s base and jitter 0.5 (waits of 2, 4, 8 ... 128 s, each
  cut by up to half), so a failing notification call is retried for about
  2 to 4 minutes (127 s to 254 s), about 3 on average. Each call has a 10 s timeout. The worker
  rethrows the error so BullMQ retries it. It throws BullMQ's
  `UnrecoverableError` for a 4xx response other than 408 and 429, and for an
  error that is not an HTTP error at all (for example a missing
  `SERVICE_JWT_SECRET`), so those jobs fail at once. A 401 or 403 is terminal
  by design: the token is signed fresh on every attempt, so it means a secret
  or audience mismatch that only an operator can fix. A network error with no
  response, a timeout, a 5xx, a 408 and a 429 are retried. The options are set
  on each add, not as queue defaults.
- Retrying is safe because the notification send route dedupes by event id.
  The worker sends `eventId: "queue:<job id>"` when the job id is the outbox
  row id (a UUID), and the route stores it in the unique `sourceEventId`
  column. A repeated call creates nothing and answers `{ id, deduped: true }`
  (`id` is null if the first row was deleted since). If the event id belongs
  to another user's notification, the answer is 409 and no row data is
  returned. In every duplicate case there is no second email trigger and no
  second realtime push, so the push happens at most once on a retried call: if
  an attempt saved the row but failed before the push, the retry does not push
  it, and the user sees the notification on the next fetch. A job with a
  numeric id that BullMQ assigned itself sends no event id, because such ids
  can repeat after a Redis reset. The route accepts only `queue:` ids, which
  keeps them apart from a Kafka event id in the same column.
- Rollout order: deploy the notification service before the queue worker. The
  old route rejects an `eventId` with 400 (unknown field), and the new worker
  treats a 400 as terminal, so a worker deployed first would fail every job.
- The outbox relay marks a row sent once its job is queued, so it does not
  redeliver a job that fails in the worker. A job that uses up its attempts, or
  fails with an `UnrecoverableError`, stays in BullMQ's failed set, and that
  worker notification is not sent until someone re-runs the job, and a job lost
  in Redis after the relay marked its row sent is not sent at all. Because the
  Kafka consumer no longer records the create and completion notifications, no
  second copy covers either case. No
  `removeOnFail` or `removeOnComplete` is set, because replay relies on the
  finished job still being there (see [005](./005-outbox-over-saga.md)), so the
  failed set is unbounded on purpose and needs housekeeping by an operator.
- Two cases give a different count than one per request. A PATCH that edits and
  completes in one call gives one notification ("Congratulations"), not two.
  Two concurrent completes give the winner's "Congratulations" plus the
  loser's "updated to COMPLETED": two requests, two notifications. Reopening a
  task and completing it again sets the flag again, so each completion
  notifies once.
- During a rolling deploy, any mix of old and new versions gives at most the
  earlier duplicate notification; nothing fails. Events and outbox rows written
  before the deploy carry no flag, so a completion among them can still notify
  twice until they drain. From the deploy on, the notification consumer group
  no longer reads the `task.created` topic; the job delivers that notification.
- The system runs two messaging technologies, and an engineer has to know
  both. A task change can produce both a job and an event, so the producer
  writes to two systems (see [005](./005-outbox-over-saga.md)).
- Both are at-least-once, so every consumer must tolerate a message arriving
  twice.
- Redis is now on the critical path for job delivery as well as caching.

## Alternatives

- **Kafka only.** One technology, but retries with backoff, delayed retry and
  a single-consumer work queue would have to be built on top of consumer
  groups and retry topics.
- **BullMQ only.** Simple, but a Redis queue is a poor event log: there is no
  replay for a new consumer and fan-out means one queue per consumer.
- **A broker that covers both, such as RabbitMQ.** Supports queues and
  fan-out exchanges. Not chosen because it would add a third piece of
  infrastructure instead of reusing Redis, and because Kafka's log is the
  part of the design this repository wants to demonstrate.
