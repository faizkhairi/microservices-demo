const add = jest.fn().mockResolvedValue({});
jest.mock('bullmq', () => ({ Queue: jest.fn().mockImplementation(() => ({ add })) }));

import { TaskQueueService } from './task-queue.service';

describe('TaskQueueService', () => {
  let service: TaskQueueService;

  beforeEach(() => {
    add.mockClear();
    service = new TaskQueueService();
  });

  it('uses the given job id so BullMQ ignores a replayed outbox row', async () => {
    await service.publishTaskCreated('u1', 't1', 'Title', 'evt-1');

    expect(add).toHaveBeenCalledWith(
      'task.created',
      { userId: 'u1', taskId: 't1', title: 'Title' },
      { jobId: 'evt-1' },
    );
  });

  it('uses the job id for completion jobs too', async () => {
    await service.publishTaskCompleted('u1', 't1', 'Title', 'evt-2');

    expect(add).toHaveBeenCalledWith(
      'task.completed',
      { userId: 'u1', taskId: 't1', title: 'Title' },
      { jobId: 'evt-2' },
    );
  });

  it('adds the job without options when no job id is given', async () => {
    await service.publishTaskCreated('u1', 't1', 'Title');

    expect(add).toHaveBeenCalledWith(
      'task.created',
      { userId: 'u1', taskId: 't1', title: 'Title' },
      undefined,
    );
  });
});
