import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import {
  CreateNotificationDto,
  NotificationChannel,
} from './dto/create-notification.dto';
import { NotificationsGateway } from '../realtime/notifications.gateway';

@Injectable()
export class NotificationsService {
  constructor(
    private prisma: PrismaService,
    private emailService: EmailService,
    private notificationsGateway: NotificationsGateway,
  ) {}

  /**
   * Create a notification (called by Queue Worker or other services).
   *
   * A caller that retries sends an `eventId`, stored in the unique
   * `sourceEventId` column. A repeated call with the same id creates nothing
   * and answers `{ id, deduped: true }` (`id` is null if the first row was
   * deleted since), with no email trigger and no realtime push, so a retried
   * call notifies at most once. If the id belongs to another user's
   * notification the answer is 409 and no row data is returned.
   */
  async create(createNotificationDto: CreateNotificationDto) {
    const { eventId } = createNotificationDto;

    let notification;
    try {
      notification = await this.prisma.notification.create({
        data: {
          userId: createNotificationDto.userId,
          type: createNotificationDto.type,
          channel: createNotificationDto.channel,
          subject: createNotificationDto.subject,
          message: createNotificationDto.message,
          // Set only when present: a missing key keeps the column null.
          ...(eventId ? { sourceEventId: eventId } : {}),
        },
      });
    } catch (err) {
      // The unique constraint on sourceEventId: this call was already handled.
      if (eventId && this.isSourceEventIdViolation(err)) {
        const existing = await this.prisma.notification.findUnique({
          where: { sourceEventId: eventId },
          select: { id: true, userId: true },
        });
        if (existing && existing.userId !== createNotificationDto.userId) {
          throw new ConflictException('eventId is already used by another notification');
        }
        return { id: existing?.id ?? null, deduped: true as const };
      }
      throw err;
    }

    // If email channel, send email
    if (createNotificationDto.channel === NotificationChannel.EMAIL) {
      // Note: We don't have the user's email here, this is simplified
      // In production, you'd query the Auth Service or have email in DTO
      console.log('📧 Email notification triggered:', notification.id);
    }

    this.pushRealtime(notification.userId, notification);

    return notification;
  }

  /**
   * Get all notifications for a user
   */
  async findAll(userId: string, unreadOnly: boolean = false) {
    const where: any = { userId };
    if (unreadOnly) {
      where.read = false;
    }

    return this.prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Mark notification as read
   */
  async markAsRead(id: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });

    if (!notification) {
      throw new NotFoundException('Notification not found');
    }

    if (notification.userId !== userId) {
      throw new ForbiddenException('You can only mark your own notifications');
    }

    return this.prisma.notification.update({
      where: { id },
      data: { read: true },
    });
  }

  /**
   * Create notification from a Kafka event (internal, no auth required)
   */
  async createFromKafkaEvent(data: {
    userId: string;
    type: string;
    title: string;
    message: string;
    metadata?: Record<string, unknown>;
    /** Id of the source event. A redelivered event creates no second notification. */
    eventId?: string;
  }) {
    let notification;
    try {
      notification = await this.prisma.notification.create({
        data: {
          userId: data.userId,
          subject: data.title,
          message: data.message,
          channel: NotificationChannel.IN_APP,
          sourceEventId: data.eventId,
        },
      });
    } catch (err) {
      // The unique constraint on sourceEventId: this event was already handled.
      if (data.eventId && this.isSourceEventIdViolation(err)) {
        return null;
      }
      throw err;
    }

    this.pushRealtime(notification.userId, notification);

    return notification;
  }

  /**
   * Delete notification
   */
  async remove(id: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });

    if (!notification) {
      throw new NotFoundException('Notification not found');
    }

    if (notification.userId !== userId) {
      throw new ForbiddenException('You can only delete your own notifications');
    }

    await this.prisma.notification.delete({
      where: { id },
    });

    return {
      message: 'Notification deleted successfully',
    };
  }

  /**
   * True for a Prisma P2002 on the sourceEventId column only. A violation on
   * another column is a real error and must surface. `meta.target` is an array
   * of field names or, for some connectors, the index name as a string.
   */
  private isSourceEventIdViolation(err: unknown): boolean {
    const e = err as { code?: string; meta?: { target?: unknown } } | null;
    if (e?.code !== 'P2002') return false;
    const target = e.meta?.target;
    if (Array.isArray(target)) return target.includes('sourceEventId');
    return typeof target === 'string' && target.includes('sourceEventId');
  }

  private pushRealtime(
    userId: string,
    notification: {
      id: string;
      userId: string;
      type: string;
      channel: string;
      subject: string | null;
      message: string;
      read: boolean;
      createdAt: Date;
    },
  ) {
    this.notificationsGateway.emitToUser(userId, notification);
  }
}
