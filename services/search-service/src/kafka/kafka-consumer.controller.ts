import { Controller, Logger } from '@nestjs/common';
import { Ctx, EventPattern, KafkaContext, Payload } from '@nestjs/microservices';
import { SearchService } from '../search/search.service';

type TaskCreated = { userId: string; taskId: string; title: string; seq?: number };
type TaskUpdated = TaskCreated & { status: string };
type TaskDeleted = { userId?: string; taskId: string; seq?: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasStrings = (value: Record<string, unknown>, fields: string[]): boolean =>
  fields.every((field) => typeof value[field] === 'string');

@Controller()
export class KafkaConsumerController {
  private readonly logger = new Logger(KafkaConsumerController.name);

  constructor(private readonly searchService: SearchService) {}

  /**
   * A handler that throws makes kafkajs retry the same offset, and this
   * service has no dead-letter topic, so a message that can never be handled
   * would stall its partition for good. A payload that is not the shape the
   * producer sends is such a message: it is logged at error, with the topic,
   * partition and offset when the context has them, and dropped. The producer
   * (task-service) always sends the fields checked here, so a failure means a
   * foreign or corrupt message, not a transient fault.
   */
  private isValid<T>(
    pattern: string,
    payload: unknown,
    requiredStrings: string[],
    context: KafkaContext | undefined,
  ): payload is T {
    if (isRecord(payload) && hasStrings(payload, requiredStrings)) {
      return true;
    }
    this.logger.error(
      `Dropping a malformed ${pattern} message (${this.locate(pattern, context)}): ` +
        `expected an object with string ${requiredStrings.join(', ')}; got ${describePayload(payload)}. ` +
        'It cannot be handled and retrying would stall the partition.',
    );
    return false;
  }

  private locate(pattern: string, context: KafkaContext | undefined): string {
    const parts = [`topic ${safe(() => context?.getTopic()) ?? pattern}`];
    const partition = safe(() => context?.getPartition());
    if (partition !== undefined) parts.push(`partition ${partition}`);
    const offset = safe(() => context?.getMessage()?.offset);
    if (offset !== undefined) parts.push(`offset ${offset}`);
    return parts.join(', ');
  }

  @EventPattern('task.created')
  async handleTaskCreated(@Payload() payload: TaskCreated, @Ctx() context?: KafkaContext) {
    if (!this.isValid<TaskCreated>('task.created', payload, ['taskId', 'userId', 'title'], context)) return;
    this.logger.log(`[Kafka] Indexing new task: ${payload.taskId}`);
    await this.searchService.indexTask(payload.taskId, payload.userId, payload.title, undefined, payload.seq);
  }

  @EventPattern('task.updated')
  async handleTaskUpdated(@Payload() payload: TaskUpdated, @Ctx() context?: KafkaContext) {
    if (!this.isValid<TaskUpdated>('task.updated', payload, ['taskId', 'userId', 'title', 'status'], context)) return;
    this.logger.log(`[Kafka] Updating task index: ${payload.taskId}`);
    await this.searchService.indexTask(payload.taskId, payload.userId, payload.title, payload.status, payload.seq);
  }

  @EventPattern('task.deleted')
  async handleTaskDeleted(@Payload() payload: TaskDeleted, @Ctx() context?: KafkaContext) {
    if (!this.isValid<TaskDeleted>('task.deleted', payload, ['taskId'], context)) return;
    this.logger.log(`[Kafka] Removing task from index: ${payload.taskId}`);
    await this.searchService.deleteTask(payload.taskId, payload.seq);
  }
}

/** A short, safe description of a bad payload for the log (never the whole body). */
function describePayload(payload: unknown): string {
  if (payload === null) return 'null';
  if (Array.isArray(payload)) return 'an array';
  if (isRecord(payload)) return `an object with keys [${Object.keys(payload).slice(0, 10).join(', ')}]`;
  return typeof payload;
}

/** Context getters can throw or be absent on a non-Kafka transport; logging must not. */
function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
