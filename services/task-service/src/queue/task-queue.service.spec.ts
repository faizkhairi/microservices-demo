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

  const retryOptions = {
    attempts: 8,
    backoff: { type: 'exponential', delay: 2000, jitter: 0.5 },
  };

  it('uses the given job id so BullMQ ignores a replayed outbox row', async () => {
    await service.publishTaskCreated('u1', 't1', 'Title', 'evt-1');

    expect(add).toHaveBeenCalledWith(
      'task.created',
      { userId: 'u1', taskId: 't1', title: 'Title' },
      { jobId: 'evt-1', ...retryOptions },
    );
  });

  it('uses the job id for completion jobs too', async () => {
    await service.publishTaskCompleted('u1', 't1', 'Title', 'evt-2');

    expect(add).toHaveBeenCalledWith(
      'task.completed',
      { userId: 'u1', taskId: 't1', title: 'Title' },
      { jobId: 'evt-2', ...retryOptions },
    );
  });

  it('adds the job with only the retry options when no job id is given', async () => {
    await service.publishTaskCreated('u1', 't1', 'Title');

    expect(add).toHaveBeenCalledWith(
      'task.created',
      { userId: 'u1', taskId: 't1', title: 'Title' },
      retryOptions,
    );
  });

  // The worker retries a failed notification call: 8 attempts with a 2 s
  // exponential base (2+4+8+16+32+64+128 s of waits, 254 s at most). Jitter 0.5
  // shortens each wait by up to half, so retries do not arrive in lockstep:
  // 127 s at least, about 3 minutes on average, 254 s (about 4 minutes) at most.
  // That is safe because the send route dedupes by event id, and the job id
  // stays the same on every attempt. A 4xx other than 408 or 429 fails at once
  // in the worker. removeOnFail and removeOnComplete stay unset: a job that
  // exhausts its attempts stays in the failed set, which replay needs.
  describe('retries with backoff', () => {
    it.each([
      ['task.created with a job id', () => service.publishTaskCreated('u1', 't1', 'Title', 'evt-1')],
      ['task.created without a job id', () => service.publishTaskCreated('u1', 't1', 'Title')],
      ['task.completed with a job id', () => service.publishTaskCompleted('u1', 't1', 'Title', 'evt-2')],
      ['task.completed without a job id', () => service.publishTaskCompleted('u1', 't1', 'Title')],
    ])('adds the job for %s with 8 attempts and exponential backoff from 2 s with 50% jitter', async (_label, publish) => {
      await publish();

      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0][2]).toMatchObject(retryOptions);
    });

    it('keeps failed and completed jobs: removeOnFail and removeOnComplete stay unset', async () => {
      await service.publishTaskCreated('u1', 't1', 'Title', 'evt-1');

      const options = add.mock.calls[0][2] as Record<string, unknown>;
      expect(options).not.toHaveProperty('removeOnFail');
      expect(options).not.toHaveProperty('removeOnComplete');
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
