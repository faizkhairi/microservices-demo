import { PATTERN_METADATA } from '@nestjs/microservices/constants';
import { KafkaConsumerController } from './kafka-consumer.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('KafkaConsumerController', () => {
  let controller: KafkaConsumerController;
  let notifications: { createFromKafkaEvent: jest.Mock };

  const base = { userId: 'user-1', taskId: 'task-1', title: 'Write tests', status: 'COMPLETED' };

  beforeEach(() => {
    notifications = { createFromKafkaEvent: jest.fn().mockResolvedValue(undefined) };
    controller = new KafkaConsumerController(notifications as unknown as NotificationsService);
  });

  describe('handleTaskUpdated', () => {
    it('creates no notification when the task became completed (the task.completed job delivers it)', async () => {
      await controller.handleTaskUpdated({ ...base, eventId: 'evt-1', becameCompleted: true });

      expect(notifications.createFromKafkaEvent).not.toHaveBeenCalled();
    });

    it('creates one notification when the task did not become completed', async () => {
      await controller.handleTaskUpdated({
        ...base,
        status: 'PENDING',
        title: 'Renamed',
        eventId: 'evt-2',
        becameCompleted: false,
      });

      expect(notifications.createFromKafkaEvent).toHaveBeenCalledTimes(1);
      expect(notifications.createFromKafkaEvent).toHaveBeenCalledWith({
        userId: 'user-1',
        eventId: 'evt-2',
        type: 'TASK_UPDATED',
        title: 'Task Updated',
        message: 'Task "Renamed" updated to PENDING',
        metadata: { taskId: 'task-1', status: 'PENDING' },
      });
    });

    it('skips only on a boolean true: a string "true" still creates the notification', async () => {
      const payload = { ...base, eventId: 'evt-4', becameCompleted: 'true' } as unknown as Parameters<
        KafkaConsumerController['handleTaskUpdated']
      >[0];

      await controller.handleTaskUpdated(payload);

      expect(notifications.createFromKafkaEvent).toHaveBeenCalledTimes(1);
    });

    it('creates one notification when the flag is missing (event from an older producer)', async () => {
      await controller.handleTaskUpdated({ ...base, eventId: 'evt-3' });

      expect(notifications.createFromKafkaEvent).toHaveBeenCalledTimes(1);
      expect(notifications.createFromKafkaEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'TASK_UPDATED', eventId: 'evt-3' }),
      );
    });
  });

  describe('handleTaskDeleted', () => {
    it('creates one notification', async () => {
      await controller.handleTaskDeleted({ userId: 'user-1', taskId: 'task-1', eventId: 'evt-4' });

      expect(notifications.createFromKafkaEvent).toHaveBeenCalledTimes(1);
      expect(notifications.createFromKafkaEvent).toHaveBeenCalledWith({
        userId: 'user-1',
        eventId: 'evt-4',
        type: 'TASK_DELETED',
        title: 'Task Deleted',
        message: 'Task task-1 was deleted',
        metadata: { taskId: 'task-1' },
      });
    });
  });

  describe('registered event patterns', () => {
    const registered = (): unknown[] =>
      Object.getOwnPropertyNames(KafkaConsumerController.prototype)
        .filter((name) => name !== 'constructor')
        .map((name) => Reflect.getMetadata(PATTERN_METADATA, KafkaConsumerController.prototype[name as keyof KafkaConsumerController]))
        .filter((metadata) => metadata !== undefined)
        .flat();

    it('does not register task.created (the queue worker delivers that notification)', () => {
      expect(registered()).not.toContain('task.created');
    });

    it('registers task.updated and task.deleted', () => {
      expect(registered()).toEqual(expect.arrayContaining(['task.updated', 'task.deleted']));
    });
  });
});
