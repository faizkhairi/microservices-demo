import { Logger } from '@nestjs/common';
import { KafkaConsumerController } from './kafka-consumer.controller';

describe('KafkaConsumerController', () => {
  const makeController = () => {
    const searchService = {
      indexTask: jest.fn().mockResolvedValue(undefined),
      deleteTask: jest.fn().mockResolvedValue(undefined),
    };
    return { controller: new KafkaConsumerController(searchService as any), searchService };
  };

  it('passes the event seq on task.created', async () => {
    const { controller, searchService } = makeController();

    await controller.handleTaskCreated({ userId: 'u1', taskId: 't1', title: 'A', seq: 7 });

    expect(searchService.indexTask).toHaveBeenCalledWith('t1', 'u1', 'A', undefined, 7);
  });

  it('passes the event seq on task.updated', async () => {
    const { controller, searchService } = makeController();

    await controller.handleTaskUpdated({ userId: 'u1', taskId: 't1', title: 'A', status: 'COMPLETED', seq: 9 });

    expect(searchService.indexTask).toHaveBeenCalledWith('t1', 'u1', 'A', 'COMPLETED', 9);
  });

  it('passes the event seq on task.deleted', async () => {
    const { controller, searchService } = makeController();

    await controller.handleTaskDeleted({ userId: 'u1', taskId: 't1', seq: 12 });

    expect(searchService.deleteTask).toHaveBeenCalledWith('t1', 12);
  });

  it('passes no seq for an event that has none', async () => {
    const { controller, searchService } = makeController();

    await controller.handleTaskDeleted({ userId: 'u1', taskId: 't1' });

    expect(searchService.deleteTask).toHaveBeenCalledWith('t1', undefined);
  });

  /**
   * A handler that throws makes kafkajs retry the same offset, so a malformed
   * message would stall its partition for good. It is logged and dropped.
   */
  describe('malformed payloads', () => {
    let errorSpy: jest.SpyInstance;
    beforeEach(() => {
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    const kafkaContext = (topic: string, partition: number, offset: string) => ({
      getTopic: () => topic,
      getPartition: () => partition,
      getMessage: () => ({ offset }),
    });

    const handlers = {
      'task.created': (c: KafkaConsumerController, p: any, ctx?: any) => c.handleTaskCreated(p, ctx),
      'task.updated': (c: KafkaConsumerController, p: any, ctx?: any) => c.handleTaskUpdated(p, ctx),
      'task.deleted': (c: KafkaConsumerController, p: any, ctx?: any) => c.handleTaskDeleted(p, ctx),
    } as const;

    describe.each(Object.keys(handlers) as (keyof typeof handlers)[])('%s', (pattern) => {
      it.each([[null], [undefined], ['a string'], [42], [[]]])(
        'drops %p without calling the service, and does not throw',
        async (payload) => {
          const { controller, searchService } = makeController();

          await expect(handlers[pattern](controller, payload)).resolves.toBeUndefined();

          expect(searchService.indexTask).not.toHaveBeenCalled();
          expect(searchService.deleteTask).not.toHaveBeenCalled();
          expect(errorSpy).toHaveBeenCalledTimes(1);
        },
      );

      it('drops a payload with no taskId', async () => {
        const { controller, searchService } = makeController();

        await expect(handlers[pattern](controller, { userId: 'u1', title: 'A', status: 'PENDING' })).resolves.toBeUndefined();

        expect(searchService.indexTask).not.toHaveBeenCalled();
        expect(searchService.deleteTask).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledTimes(1);
      });

      it('logs the topic, partition and offset when the context has them', async () => {
        const { controller } = makeController();

        await handlers[pattern](controller, null, kafkaContext(pattern, 3, '1042'));

        const line = String(errorSpy.mock.calls[0][0]);
        expect(line).toContain(pattern);
        expect(line).toContain('partition 3');
        expect(line).toContain('offset 1042');
      });

      it('still logs when there is no context', async () => {
        const { controller } = makeController();

        await handlers[pattern](controller, null);

        expect(String(errorSpy.mock.calls[0][0])).toContain(pattern);
      });
    });

    it.each([
      ['task.created', { userId: 'u1', taskId: 't1' }],
      ['task.created', { userId: 1, taskId: 't1', title: 'A' }],
      ['task.updated', { userId: 'u1', taskId: 't1', title: 'A' }],
      ['task.updated', { userId: 'u1', taskId: 't1', title: 'A', status: 5 }],
    ] as const)('drops a %s payload with a missing or mistyped field: %j', async (pattern, payload) => {
      const { controller, searchService } = makeController();

      await expect(handlers[pattern](controller, payload)).resolves.toBeUndefined();

      expect(searchService.indexTask).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('accepts a task.deleted payload that has only a taskId', async () => {
      const { controller, searchService } = makeController();

      await controller.handleTaskDeleted({ taskId: 't1' } as any);

      expect(searchService.deleteTask).toHaveBeenCalledWith('t1', undefined);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('lets a failure from the service propagate, so a retryable error is retried', async () => {
      const { controller, searchService } = makeController();
      searchService.indexTask.mockRejectedValueOnce(new Error('es down'));

      await expect(controller.handleTaskCreated({ userId: 'u1', taskId: 't1', title: 'A' })).rejects.toThrow('es down');
    });
  });
});
