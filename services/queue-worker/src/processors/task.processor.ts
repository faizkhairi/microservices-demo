import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import axios from 'axios';
import { signServiceToken } from '../auth/service-token';
import { withJobSpan } from './trace-context';

/** The outbox relay passes a row id (a UUID) as the BullMQ job id. */
const RELAY_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Longest title put in a message: the send route caps a message at 2000 characters. */
const MAX_TITLE_LENGTH = 500;
/** Longest slice of the server's reason kept in an UnrecoverableError message. */
const MAX_REASON_LENGTH = 200;
/** A call that hangs fails the attempt instead of holding the job. */
const REQUEST_TIMEOUT_MS = 10000;

const shortTitle = (title: unknown): string => {
  const text = String(title ?? '');
  return text.length > MAX_TITLE_LENGTH ? text.slice(0, MAX_TITLE_LENGTH) + '...' : text;
};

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
   * Decide what a failed send means for the job.
   *
   * - An error that is not an axios error (for example a missing
   *   SERVICE_JWT_SECRET while signing the token, or a bug) is deterministic,
   *   so the job fails at once.
   * - A 4xx other than 408 and 429 fails at once as well. That includes 401 and
   *   403 on purpose: the token is signed fresh on every attempt, so a 401 means
   *   a secret or audience mismatch that a retry cannot fix and an operator
   *   must. The message carries a capped slice of the server's reason.
   * - No response (network error, timeout), a 5xx, 408 and 429 are rethrown
   *   unchanged so BullMQ retries them with backoff.
   */
  private classify(error: any): Error {
    if (!error?.isAxiosError) {
      return new UnrecoverableError(`Job failed outside the notification call: ${error?.message ?? error}`);
    }
    const status = error.response?.status;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new UnrecoverableError(
        `Notification service rejected the request (HTTP ${status}): ${error.message}${this.reason(error.response?.data)}`,
      );
    }
    return error;
  }

  /** A capped slice of the response body, as `; reason: ...`, or nothing. */
  private reason(data: unknown): string {
    let text: string | undefined;
    try {
      text = typeof data === 'string' ? data : JSON.stringify(data);
    } catch {
      text = undefined;
    }
    return text ? `; reason: ${text.slice(0, MAX_REASON_LENGTH)}` : '';
  }

  /** The notification service requires a JWT on every route that writes. */
  private authConfig() {
    return {
      headers: { Authorization: `Bearer ${signServiceToken()}` },
      timeout: REQUEST_TIMEOUT_MS,
    };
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
          message: `Your task "${shortTitle(title)}" has been created successfully!`,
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
          message: `Congratulations! You completed "${shortTitle(title)}"`,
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
