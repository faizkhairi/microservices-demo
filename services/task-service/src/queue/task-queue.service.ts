import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { injectTraceContext } from './trace-context';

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
   * same id, so a replayed outbox row does not enqueue a duplicate.
   */
  async publishTaskCreated(userId: string, taskId: string, title: string, jobId?: string) {
    await this.taskQueue.add(
      'task.created',
      injectTraceContext({ userId, taskId, title }),
      jobId ? { jobId } : undefined,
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
      jobId ? { jobId } : undefined,
    );
    console.log(`📤 Published task.completed job for task ${taskId}`);
  }
}
