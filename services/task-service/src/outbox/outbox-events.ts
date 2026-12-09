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
  payload: Record<string, string>;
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
    // BullMQ: retry queue for notification delivery
    { channel: 'BULLMQ', eventType: 'task.created', aggregateId: task.id, payload },
    // Kafka: event stream for downstream consumers (search, notifications)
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
