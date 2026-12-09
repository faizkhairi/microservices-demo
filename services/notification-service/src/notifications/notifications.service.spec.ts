import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { NotificationChannel } from './dto/create-notification.dto';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let prisma: {
    notification: {
      create: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
  };
  let gateway: { emitToUser: jest.Mock };

  const ownerId = 'user-1';
  const otherUserId = 'user-2';

  beforeEach(async () => {
    prisma = {
      notification: {
        create: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    gateway = { emitToUser: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: {} },
        { provide: NotificationsGateway, useValue: gateway },
      ],
    }).compile();

    service = module.get<NotificationsService>(NotificationsService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    it('persists the notification and pushes it to the owning user in real time', async () => {
      const notification = {
        id: 'n-1',
        userId: ownerId,
        channel: NotificationChannel.IN_APP,
      };
      prisma.notification.create.mockResolvedValue(notification);

      const result = await service.create({
        userId: ownerId,
        type: 'INFO' as any,
        channel: NotificationChannel.IN_APP,
        message: 'hello',
      });

      expect(result).toBe(notification);
      expect(gateway.emitToUser).toHaveBeenCalledWith(ownerId, notification);
    });
  });

  describe('findAll', () => {
    it('filters to unread notifications only when requested', async () => {
      prisma.notification.findMany.mockResolvedValue([]);

      await service.findAll(ownerId, true);

      expect(prisma.notification.findMany).toHaveBeenCalledWith({
        where: { userId: ownerId, read: false },
        orderBy: { createdAt: 'desc' },
      });
    });
  });

  describe('markAsRead', () => {
    it('throws NotFoundException when the notification does not exist', async () => {
      prisma.notification.findUnique.mockResolvedValue(null);

      await expect(service.markAsRead('missing', ownerId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('rejects marking a notification owned by another user as read', async () => {
      prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: otherUserId });

      await expect(service.markAsRead('n-1', ownerId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.notification.update).not.toHaveBeenCalled();
    });

    it('marks the notification as read for its owner', async () => {
      prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: ownerId });
      prisma.notification.update.mockResolvedValue({ id: 'n-1', userId: ownerId, read: true });

      const result = await service.markAsRead('n-1', ownerId);

      expect(result.read).toBe(true);
      expect(prisma.notification.update).toHaveBeenCalledWith({
        where: { id: 'n-1' },
        data: { read: true },
      });
    });
  });

  describe('remove', () => {
    it('rejects deleting a notification owned by another user', async () => {
      prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: otherUserId });

      await expect(service.remove('n-1', ownerId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.notification.delete).not.toHaveBeenCalled();
    });

    it('deletes the notification for its owner', async () => {
      prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: ownerId });
      prisma.notification.delete.mockResolvedValue({});

      const result = await service.remove('n-1', ownerId);

      expect(result).toEqual({ message: 'Notification deleted successfully' });
    });
  });

  describe('createFromKafkaEvent', () => {
    it('creates an IN_APP notification from the event payload and pushes it in real time', async () => {
      const notification = { id: 'n-2', userId: ownerId };
      prisma.notification.create.mockResolvedValue(notification);

      await service.createFromKafkaEvent({
        userId: ownerId,
        type: 'INFO',
        title: 'Task done',
        message: 'Your task finished',
      });

      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: {
          userId: ownerId,
          subject: 'Task done',
          message: 'Your task finished',
          channel: NotificationChannel.IN_APP,
        },
      });
      expect(gateway.emitToUser).toHaveBeenCalledWith(ownerId, notification);
    });

    it('stores the event id so a redelivered event can be recognised', async () => {
      prisma.notification.create.mockResolvedValue({ id: 'n-3', userId: ownerId });

      await service.createFromKafkaEvent({
        userId: ownerId,
        type: 'INFO',
        title: 'Task done',
        message: 'Your task finished',
        eventId: 'evt-1',
      });

      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ sourceEventId: 'evt-1' }),
      });
    });

    it('creates no second notification and pushes nothing when the event was already handled', async () => {
      prisma.notification.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );

      const result = await service.createFromKafkaEvent({
        userId: ownerId,
        type: 'INFO',
        title: 'Task done',
        message: 'Your task finished',
        eventId: 'evt-1',
      });

      expect(result).toBeNull();
      expect(gateway.emitToUser).not.toHaveBeenCalled();
    });

    it('still surfaces other database errors so the event is retried', async () => {
      prisma.notification.create.mockRejectedValue(new Error('connection lost'));

      await expect(
        service.createFromKafkaEvent({
          userId: ownerId,
          type: 'INFO',
          title: 'Task done',
          message: 'Your task finished',
          eventId: 'evt-1',
        }),
      ).rejects.toThrow('connection lost');
    });

    it('does not swallow a unique violation for an event without an id', async () => {
      prisma.notification.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );

      await expect(
        service.createFromKafkaEvent({
          userId: ownerId,
          type: 'INFO',
          title: 'Task done',
          message: 'Your task finished',
        }),
      ).rejects.toThrow('Unique constraint failed');
    });
  });
});
