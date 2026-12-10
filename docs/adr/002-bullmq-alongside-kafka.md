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
- Retries are available but this demo does not use them: no job sets
  `attempts` or `backoff`, so BullMQ runs each job once and marks it failed
  if the processor throws. A production setup would set `attempts` and an
  exponential `backoff` on the job options (or as queue defaults), and keep
  failed jobs for inspection with `removeOnFail`.
- The outbox relay marks a row sent once its job is queued, so it does not
  redeliver a job that fails in the worker: that worker notification is lost.
  (The Kafka consumer's separate notification for the same change is not
  affected.)
  Turning retries on safely also needs the notification send route to drop
  repeats by event id. It does not today, so a call retried after a timeout
  could notify twice.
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
