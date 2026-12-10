import { Controller, Logger } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { NotificationsService } from '../notifications/notifications.service';

interface TaskUpdatedPayload {
  userId: string;
  taskId: string;
  title: string;
  status: string;
  /** True when this update moved the task to COMPLETED. Absent on events from older producers. */
  becameCompleted?: boolean;
  eventId?: string;
}

interface TaskDeletedPayload {
  userId: string;
  taskId: string;
  eventId?: string;
}

@Controller()
export class KafkaConsumerController {
  private readonly logger = new Logger(KafkaConsumerController.name);

  constructor(private readonly notificationsService: NotificationsService) {}

  @EventPattern('task.updated')
  async handleTaskUpdated(@Payload() payload: TaskUpdatedPayload) {
    this.logger.log(`[Kafka] task.updated received: taskId=${payload.taskId}, status=${payload.status}`);
    if (payload.becameCompleted === true) {
      this.logger.debug(
        `[Kafka] task.updated skipped: taskId=${payload.taskId} became completed, the task.completed job delivers that notification`,
      );
      return;
    }
    await this.notificationsService.createFromKafkaEvent({
      userId: payload.userId,
      eventId: payload.eventId,
      type: 'TASK_UPDATED',
      title: 'Task Updated',
      message: `Task "${payload.title}" updated to ${payload.status}`,
      metadata: { taskId: payload.taskId, status: payload.status },
    });
  }

  @EventPattern('task.deleted')
  async handleTaskDeleted(@Payload() payload: TaskDeletedPayload) {
    this.logger.log(`[Kafka] task.deleted received: taskId=${payload.taskId}`);
    await this.notificationsService.createFromKafkaEvent({
      userId: payload.userId,
      eventId: payload.eventId,
      type: 'TASK_DELETED',
      title: 'Task Deleted',
      message: `Task ${payload.taskId} was deleted`,
      metadata: { taskId: payload.taskId },
    });
  }
}
