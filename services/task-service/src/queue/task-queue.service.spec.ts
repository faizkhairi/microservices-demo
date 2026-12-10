const add = jest.fn().mockResolvedValue({});
jest.mock('bullmq', () => ({ Queue: jest.fn().mockImplementation(() => ({ add })) }));

import { Queue } from 'bullmq';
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

  // A failed job is not retried by BullMQ. The outbox relay owns redelivery, so
  // a job option or queue default of `attempts` would add a second retry layer.
  describe('no BullMQ retries', () => {
    it.each([
      ['task.created with a job id', () => service.publishTaskCreated('u1', 't1', 'Title', 'evt-1')],
      ['task.created without a job id', () => service.publishTaskCreated('u1', 't1', 'Title')],
      ['task.completed with a job id', () => service.publishTaskCompleted('u1', 't1', 'Title', 'evt-2')],
      ['task.completed without a job id', () => service.publishTaskCompleted('u1', 't1', 'Title')],
    ])('sets no attempts option on the job added for %s', async (_label, publish) => {
      await publish();

      expect(add).toHaveBeenCalledTimes(1);
      const options = add.mock.calls[0][2] as Record<string, unknown> | undefined;
      expect(options ?? {}).not.toHaveProperty('attempts');
      expect(options ?? {}).not.toHaveProperty('backoff');
    });

    it('sets no default attempts on the queue itself', () => {
      const queueOptions = (Queue as unknown as jest.Mock).mock.calls.at(-1)?.[1] as
        | { defaultJobOptions?: Record<string, unknown> }
        | undefined;

      expect(queueOptions?.defaultJobOptions ?? {}).not.toHaveProperty('attempts');
    });
  });
});
