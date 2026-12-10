import { TraceCarrier, currentTraceCarrier } from '../queue/trace-context';

/**
 * Builders for the outbox rows written together with a task change.
 *
 * One row per destination: a failing BullMQ publish must not cause the Kafka
 * event to be sent again, and the other way round.
 */
export type OutboxChannelName = 'KAFKA' | 'BULLMQ';

export interface OutboxEventInput {
  channel: OutboxChannelName;
  eventType: string;
  aggregateId: string;
  payload: Record<string, string | boolean>;
  /** traceparent/tracestate of the request that wrote the row. */
  traceContext?: TraceCarrier;
}

/**
 * Stamps each event with the active trace context. Call it inside the
 * transaction that writes the rows: the relay publishes later, from a timer
 * with no active span, and restores the trace from this column.
 * Without an active span the events are returned unchanged.
 */
export function withTraceContext(events: OutboxEventInput[]): OutboxEventInput[] {
  const carrier = currentTraceCarrier();
  return Object.keys(carrier).length > 0
    ? events.map((event) => ({ ...event, traceContext: carrier }))
    : events;
}

interface TaskRef {
  id: string;
  userId: string;
  title: string;
  status: string;
}

export function taskCreatedEvents(task: TaskRef): OutboxEventInput[] {
  const payload = { userId: task.userId, taskId: task.id, title: task.title };
  return [
    // BullMQ: retry queue; the queue worker delivers the create notification
    { channel: 'BULLMQ', eventType: 'task.created', aggregateId: task.id, payload },
    // Kafka: event stream for downstream consumers (search indexing)
    { channel: 'KAFKA', eventType: 'task.created', aggregateId: task.id, payload },
  ];
}

export function taskUpdatedEvents(
  task: TaskRef,
  becameCompleted: boolean,
): OutboxEventInput[] {
  const events: OutboxEventInput[] = [];
  if (becameCompleted) {
    events.push({
      channel: 'BULLMQ',
      eventType: 'task.completed',
      aggregateId: task.id,
      payload: { userId: task.userId, taskId: task.id, title: task.title },
    });
  }
  events.push({
    channel: 'KAFKA',
    eventType: 'task.updated',
    aggregateId: task.id,
    payload: {
      userId: task.userId,
      taskId: task.id,
      title: task.title,
      status: task.status,
      // The task.completed job delivers the notification for a completion, so
      // consumers that notify skip the event when this is true.
      becameCompleted,
    },
  });
  return events;
}

export function taskDeletedEvents(task: { id: string; userId: string }): OutboxEventInput[] {
  return [
    {
      channel: 'KAFKA',
      eventType: 'task.deleted',
      aggregateId: task.id,
      payload: { userId: task.userId, taskId: task.id },
    },
  ];
}
