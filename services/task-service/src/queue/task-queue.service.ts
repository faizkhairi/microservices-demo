import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { injectTraceContext } from './trace-context';

/**
 * Per-job retry policy: 8 attempts, waiting 2 s, 4 s, 8 s ... 128 s between
 * them (254 s at most, about 4 minutes). Jitter 0.5 shortens each wait by up
 * to half, so many failed jobs do not retry in lockstep: 127 s at least (about
 * 2 minutes), about 3 minutes on average. Each attempt may also spend up to
 * the worker's 10 s request timeout. Set on each add and not as a queue
 * default, so a job added elsewhere keeps BullMQ's single attempt.
 *
 * Retrying a send is safe because the notification service dedupes by the
 * event id the worker derives from the job id, and the job id is the same on
 * every attempt. The worker fails a 4xx other than 408 and 429 at once.
 * `removeOnFail` and `removeOnComplete` stay unset: a job that exhausts its
 * attempts stays in the failed set, which replay needs, so that set is
 * unbounded.
 */
const RETRY_OPTIONS = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 2000, jitter: 0.5 },
} as const;

@Injectable()
export class TaskQueueService {
  private taskQueue: Queue;

  constructor() {
    this.taskQueue = new Queue('task', {
      connection: {
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379'),
        maxRetriesPerRequest: null,
      },
    });
  }

  /**
   * Publish task.created job to queue.
   * `jobId` makes the add idempotent: BullMQ ignores a second job with the
   * same id, so a replayed outbox row does not enqueue a duplicate. The job is
   * retried with backoff if the notification call fails (see RETRY_OPTIONS).
   */
  async publishTaskCreated(userId: string, taskId: string, title: string, jobId?: string) {
    await this.taskQueue.add(
      'task.created',
      injectTraceContext({ userId, taskId, title }),
      jobId ? { jobId, ...RETRY_OPTIONS } : RETRY_OPTIONS,
    );
    console.log(`📤 Published task.created job for task ${taskId}`);
  }

  /**
   * Publish task.completed job to queue (see publishTaskCreated for `jobId`)
   */
  async publishTaskCompleted(userId: string, taskId: string, title: string, jobId?: string) {
    await this.taskQueue.add(
      'task.completed',
      injectTraceContext({ userId, taskId, title }),
      jobId ? { jobId, ...RETRY_OPTIONS } : RETRY_OPTIONS,
    );
    console.log(`📤 Published task.completed job for task ${taskId}`);
  }
}
