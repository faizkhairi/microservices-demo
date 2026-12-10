# 002. Use BullMQ for jobs and Kafka for events

Status: Accepted
Date: 2026-12-09

## Context

Two different kinds of message leave the task service when a task changes:

- A **job**: a unit of work that one worker must carry out and may need to
  retry, for example delivering a notification.
- An **event**: a statement that something happened, which any number of
  services may react to, for example indexing the task for search or recording
  a notification.

Jobs need a single consumer, visibility into failed work and, in a real
deployment, retries with backoff. Events need fan-out to independent consumers, a durable log and the
ability for a new consumer to catch up.

## Decision

Use BullMQ (on the Redis instance the stack already runs for caching) for jobs
and Kafka for events. The task service enqueues `task.created` and
`task.completed` jobs for the queue worker, and publishes `task.created`,
`task.updated` and `task.deleted` events that the search and notification
services consume in their own consumer groups.

## Consequences

- Each mechanism is used for what it does well: BullMQ offers per-job
  retries with backoff and a deterministic `jobId` for deduplication; Kafka
  gives fan-out and per-key ordering (events are keyed by task id).
- Jobs are retried. Each job is added with `attempts: 8` and an exponential
  `backoff` with a 2 s base (waits of 2, 4, 8 ... 128 s), so a failing
  notification call is retried for about 4 minutes. The worker rethrows the
  error so BullMQ retries it. It throws BullMQ's `UnrecoverableError` for a 4xx
  response other than 408 and 429, so a bad request or an auth failure fails at
  once. A network error with no response, a 5xx, a 408 and a 429 are retried.
  The options are set on each add, not as queue defaults.
- Retrying is safe because the notification send route dedupes by event id.
  The worker sends `eventId: "queue:<job id>"` when the job id is the outbox
  row id (a UUID), and the route stores it in the unique `sourceEventId`
  column. A repeated call returns the first notification and sends no second
  email trigger or realtime push. A job with a numeric id that BullMQ assigned
  itself sends no event id, because such ids can repeat after a Redis reset.
  The `queue:` prefix keeps the id apart from a Kafka event id in the same
  column.
- The outbox relay marks a row sent once its job is queued, so it does not
  redeliver a job that fails in the worker. A job that uses up its attempts, or
  fails with an `UnrecoverableError`, stays in BullMQ's failed set, and that
  worker notification is not sent until someone re-runs the job. No
  `removeOnFail` or `removeOnComplete` is set, because replay relies on the
  finished job still being there (see [005](./005-outbox-over-saga.md)), so the
  failed set is unbounded and needs housekeeping by an operator. (The Kafka
  consumer's separate notification for the same change is not affected.)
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
