import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { CreateNotificationDto, NotificationChannel } from './dto/create-notification.dto';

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

    describe('with an eventId', () => {
      const uniqueViolation = (target: unknown = ['sourceEventId']) =>
        Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: target === null ? undefined : { target },
        });
      const row = { id: 'n-1', userId: ownerId, channel: NotificationChannel.IN_APP };
      // The DTO carries the event id; the cast keeps the spec compiling on its own.
      const dto = (extra: Record<string, unknown> = {}) =>
        ({
          userId: ownerId,
          type: 'INFO',
          channel: NotificationChannel.IN_APP,
          message: 'hello',
          ...extra,
        }) as unknown as CreateNotificationDto;

      it('stores the event id in sourceEventId and not under its own name', async () => {
        prisma.notification.create.mockResolvedValue(row);

        await service.create(dto({ eventId: 'queue:abc' }));

        const { data } = prisma.notification.create.mock.calls[0][0];
        expect(data).toEqual({
          userId: ownerId,
          type: 'INFO',
          channel: NotificationChannel.IN_APP,
          message: 'hello',
          sourceEventId: 'queue:abc',
        });
        expect(data).not.toHaveProperty('eventId');
      });

      it('creates one row and one push for the same eventId sent twice, and answers the second call with the id only', async () => {
        prisma.notification.create
          .mockResolvedValueOnce(row)
          .mockRejectedValueOnce(uniqueViolation());
        prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: ownerId });

        const first = await service.create(dto({ eventId: 'queue:abc' }));
        const second = await service.create(dto({ eventId: 'queue:abc' }));

        expect(first).toBe(row);
        expect(second).toEqual({ id: 'n-1', deduped: true });
        expect(prisma.notification.findUnique).toHaveBeenCalledTimes(1);
        expect(prisma.notification.findUnique).toHaveBeenCalledWith({
          where: { sourceEventId: 'queue:abc' },
          select: { id: true, userId: true },
        });
        expect(gateway.emitToUser).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['an array target', ['sourceEventId']],
        ['a string index name', 'Notification_sourceEventId_key'],
      ])('treats a unique violation with %s as a duplicate', async (_label, target) => {
        prisma.notification.create.mockRejectedValue(uniqueViolation(target));
        prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: ownerId });

        await expect(service.create(dto({ eventId: 'queue:abc' }))).resolves.toEqual({
          id: 'n-1',
          deduped: true,
        });
      });

      it.each([
        ['another column', ['id']],
        ['another index name', 'Notification_pkey'],
        ['no meta at all', null],
      ])('rethrows a unique violation on %s', async (_label, target) => {
        prisma.notification.create.mockRejectedValue(uniqueViolation(target));

        await expect(service.create(dto({ eventId: 'queue:abc' }))).rejects.toThrow(
          'Unique constraint failed',
        );
        expect(prisma.notification.findUnique).not.toHaveBeenCalled();
        expect(gateway.emitToUser).not.toHaveBeenCalled();
      });

      it('answers 409 and pushes nothing when the event id belongs to another user', async () => {
        prisma.notification.create.mockRejectedValue(uniqueViolation());
        prisma.notification.findUnique.mockResolvedValue({ id: 'n-9', userId: otherUserId });

        const err = await service.create(dto({ eventId: 'queue:abc' })).catch((e) => e);

        expect(err).toBeInstanceOf(ConflictException);
        expect(err.getStatus()).toBe(409);
        expect(JSON.stringify(err.getResponse())).not.toContain('n-9');
        expect(JSON.stringify(err.getResponse())).not.toContain(otherUserId);
        expect(gateway.emitToUser).not.toHaveBeenCalled();
      });

      it('answers {id: null, deduped: true} and pushes nothing when the first row was deleted since', async () => {
        prisma.notification.create.mockRejectedValue(uniqueViolation());
        prisma.notification.findUnique.mockResolvedValue(null);

        const result = await service.create(dto({ eventId: 'queue:abc' }));

        expect(result).toEqual({ id: null, deduped: true });
        expect(gateway.emitToUser).not.toHaveBeenCalled();
      });

      it('skips the email trigger and the push for a duplicate EMAIL notification', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        prisma.notification.create.mockRejectedValue(uniqueViolation());
        prisma.notification.findUnique.mockResolvedValue({ id: 'n-1', userId: ownerId });

        const result = await service.create(
          dto({ eventId: 'queue:abc', channel: NotificationChannel.EMAIL }),
        );

        expect(result).toEqual({ id: 'n-1', deduped: true });
        expect(log).not.toHaveBeenCalled();
        expect(gateway.emitToUser).not.toHaveBeenCalled();
        log.mockRestore();
      });

      it('creates two rows for two different eventIds', async () => {
        prisma.notification.create
          .mockResolvedValueOnce({ ...row, id: 'n-1' })
          .mockResolvedValueOnce({ ...row, id: 'n-2' });

        await service.create(dto({ eventId: 'queue:a' }));
        await service.create(dto({ eventId: 'queue:b' }));

        expect(prisma.notification.findUnique).not.toHaveBeenCalled();
        expect(gateway.emitToUser).toHaveBeenCalledTimes(2);
      });

      it('surfaces any other database error', async () => {
        prisma.notification.create.mockRejectedValue(new Error('connection lost'));

        await expect(service.create(dto({ eventId: 'queue:abc' }))).rejects.toThrow(
          'connection lost',
        );
        expect(prisma.notification.findUnique).not.toHaveBeenCalled();
      });

      it('does not swallow a unique violation when no eventId was sent', async () => {
        prisma.notification.create.mockRejectedValue(uniqueViolation());

        await expect(service.create(dto())).rejects.toThrow('Unique constraint failed');
        expect(prisma.notification.findUnique).not.toHaveBeenCalled();
        expect(gateway.emitToUser).not.toHaveBeenCalled();
      });

      it('keeps the old behaviour when no eventId is sent: no sourceEventId on the row', async () => {
        prisma.notification.create.mockResolvedValue(row);

        await service.create(dto());

        const { data } = prisma.notification.create.mock.calls[0][0];
        expect(data).not.toHaveProperty('sourceEventId');
        expect(data).not.toHaveProperty('eventId');
      });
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
        Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { target: ['sourceEventId'] },
        }),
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

    it('does not swallow a unique violation on another column', async () => {
      prisma.notification.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { target: ['id'] },
        }),
      );

      await expect(
        service.createFromKafkaEvent({
          userId: ownerId,
          type: 'INFO',
          title: 'Task done',
          message: 'Your task finished',
          eventId: 'evt-1',
        }),
      ).rejects.toThrow('Unique constraint failed');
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
