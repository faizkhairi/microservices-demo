import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import axios from 'axios';
import { signServiceToken } from '../auth/service-token';
import { withJobSpan } from './trace-context';

/** The outbox relay passes a row id (a UUID) as the BullMQ job id. */
const RELAY_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Processor('task')
export class TaskProcessor extends WorkerHost {
  async process(job: Job<any, any, string>): Promise<any> {
    // Continue the trace of the request that enqueued this job.
    return withJobSpan(job, async () => {
      console.log(`📥 Processing job: ${job.name} (ID: ${job.id})`);

      switch (job.name) {
        case 'task.created':
          await this.handleTaskCreated(job);
          break;

        case 'task.completed':
          await this.handleTaskCompleted(job);
          break;

        default:
          console.log(`⚠️  Unknown job type: ${job.name}`);
      }
    });
  }

  /**
   * Id that lets the send route recognise a retried call: the same on every
   * attempt of one job. Only a relay job id (a UUID) is used. A numeric id
   * that BullMQ assigns itself can repeat after a Redis reset, which would
   * wrongly dedupe a new notification, so such a job sends no id. The
   * `queue:` prefix keeps it apart from a Kafka event id in the same column.
   */
  private eventId(job: Job): { eventId?: string } {
    return typeof job.id === 'string' && RELAY_JOB_ID.test(job.id)
      ? { eventId: `queue:${job.id}` }
      : {};
  }

  /**
   * Decide what a failed send means for the job. A 4xx other than 408 and 429
   * will fail the same way on every attempt (a bad request, a bad token), so
   * the job fails at once. No response (network error, timeout), a 5xx, 408 and
   * 429 are rethrown unchanged so BullMQ retries them with backoff.
   */
  private classify(error: any): Error {
    const status = error?.response?.status;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new UnrecoverableError(`Notification service rejected the request (HTTP ${status}): ${error.message}`);
    }
    return error;
  }

  /** The notification service requires a JWT on every route that writes. */
  private authConfig() {
    return { headers: { Authorization: `Bearer ${signServiceToken()}` } };
  }

  /**
   * Handle task.created job
   * Sends notification when a task is created
   */
  private async handleTaskCreated(job: Job) {
    const { userId, taskId, title } = job.data;

    try {
      // Call Notification Service to create in-app notification
      await axios.post(
        `${process.env.NOTIFICATION_SERVICE_URL}/notifications/send`,
        {
          userId,
          type: 'INFO',
          channel: 'IN_APP',
          subject: 'New Task Created',
          message: `Your task "${title}" has been created successfully!`,
          ...this.eventId(job),
        },
        this.authConfig(),
      );

      console.log(`✅ Sent notification for task ${taskId}`);
    } catch (error) {
      console.error(`❌ Failed to send notification for task ${taskId}:`, error.message);
      throw this.classify(error); // BullMQ retries it with backoff, unless it is an UnrecoverableError
    }
  }

  /**
   * Handle task.completed job
   * Sends congratulations notification when task is completed
   */
  private async handleTaskCompleted(job: Job) {
    const { userId, taskId, title } = job.data;

    try {
      // Call Notification Service to create in-app notification
      await axios.post(
        `${process.env.NOTIFICATION_SERVICE_URL}/notifications/send`,
        {
          userId,
          type: 'SUCCESS',
          channel: 'IN_APP',
          subject: 'Task Completed',
          message: `Congratulations! You completed "${title}"`,
          ...this.eventId(job),
        },
        this.authConfig(),
      );

      console.log(`✅ Sent completion notification for task ${taskId}`);
    } catch (error) {
      console.error(`❌ Failed to send completion notification for task ${taskId}:`, error.message);
      throw this.classify(error); // BullMQ retries it with backoff, unless it is an UnrecoverableError
    }
  }
}
