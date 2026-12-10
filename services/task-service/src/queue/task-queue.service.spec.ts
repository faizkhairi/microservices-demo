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

  // A failed job is not retried by BullMQ. The outbox relay redelivers only when
  // adding the job fails: once the job is queued the row is marked sent, so a
  // job whose notification call fails stays in BullMQ's failed set and that
  // notification is not sent. Retrying it safely would need the notification
  // send route to dedupe by event id, which it does not do today.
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
      const queueCalls = (Queue as unknown as jest.Mock).mock.calls;
      const queueOptions = queueCalls[queueCalls.length - 1]?.[1] as
        | { defaultJobOptions?: Record<string, unknown> }
        | undefined;

      expect(queueOptions?.defaultJobOptions ?? {}).not.toHaveProperty('attempts');
    });
  });
});
