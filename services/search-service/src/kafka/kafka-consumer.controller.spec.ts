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
});
