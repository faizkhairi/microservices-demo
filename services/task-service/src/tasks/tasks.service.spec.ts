import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { TasksService } from './tasks.service';
import { PrismaService } from '../prisma/prisma.service';
import { TaskStatus, Priority } from './dto/create-task.dto';

describe('TasksService', () => {
  let service: TasksService;
  // Reads go through the client, writes go through the transaction client.
  let prisma: {
    task: {
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      delete: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let tx: {
    task: {
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      delete: jest.Mock;
    };
    outboxEvent: { createMany: jest.Mock };
  };
  let cacheManager: { get: jest.Mock; set: jest.Mock; del: jest.Mock };

  const ownerId = 'owner-1';
  const otherUserId = 'owner-2';

  beforeEach(async () => {
    tx = {
      task: {
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUniqueOrThrow: jest.fn(),
        delete: jest.fn(),
      },
      outboxEvent: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    prisma = {
      // Write methods exist on the plain client so that a write which bypassed
      // the transaction would be recorded (and fail the tests) instead of throwing.
      task: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      $transaction: jest.fn((cb: (client: typeof tx) => unknown) => cb(tx)),
    };
    cacheManager = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TasksService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cacheManager },
      ],
    }).compile();

    service = module.get<TasksService>(TasksService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('writes the task and its outbox events in one transaction, then invalidates the cache', async () => {
      const created = { id: 'task-1', userId: ownerId, title: 'Write tests', status: TaskStatus.PENDING };
      tx.task.create.mockResolvedValue(created);

      const result = await service.create(ownerId, {
        title: 'Write tests',
        priority: Priority.MEDIUM,
      });

      expect(result).toBe(created);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.task.create).toHaveBeenCalledWith({
        data: { userId: ownerId, title: 'Write tests', priority: Priority.MEDIUM },
      });
      const payload = { userId: ownerId, taskId: 'task-1', title: 'Write tests' };
      expect(tx.outboxEvent.createMany).toHaveBeenCalledWith({
        data: [
          { channel: 'BULLMQ', eventType: 'task.created', aggregateId: 'task-1', payload },
          { channel: 'KAFKA', eventType: 'task.created', aggregateId: 'task-1', payload },
        ],
      });
      expect(cacheManager.del).toHaveBeenCalledWith(`tasks:user:${ownerId}`);
    });

    it('writes nothing outside the transaction client', async () => {
      const task = { id: 'task-1', userId: ownerId, title: 't', status: TaskStatus.PENDING };
      tx.task.create.mockResolvedValue(task);
      tx.task.update.mockResolvedValue(task);
      tx.task.delete.mockResolvedValue(task);
      prisma.task.findUnique.mockResolvedValue(task);

      await service.create(ownerId, { title: 't' } as any);
      await service.update('task-1', ownerId, { title: 'renamed' });
      await service.remove('task-1', ownerId);

      // Every write went through the transaction client...
      expect(tx.task.create).toHaveBeenCalledTimes(1);
      expect(tx.task.update).toHaveBeenCalledTimes(1);
      expect(tx.task.delete).toHaveBeenCalledTimes(1);
      expect(tx.outboxEvent.createMany).toHaveBeenCalledTimes(3);
      // ...and none through the plain client, where it would not roll back with the outbox write.
      expect(prisma.task.create).not.toHaveBeenCalled();
      expect(prisma.task.update).not.toHaveBeenCalled();
      expect(prisma.task.updateMany).not.toHaveBeenCalled();
      expect(prisma.task.delete).not.toHaveBeenCalled();
    });

    it('rejects, and leaves the cache alone, when the outbox write fails', async () => {
      tx.task.create.mockResolvedValue({ id: 'task-1', userId: ownerId, title: 't' });
      tx.outboxEvent.createMany.mockRejectedValue(new Error('outbox insert failed'));

      await expect(service.create(ownerId, { title: 't' } as any)).rejects.toThrow(
        'outbox insert failed',
      );

      // The task insert ran on the transaction client, in the same callback as
      // the failing outbox write, and that callback (and so the transaction)
      // rejected. Rolling the insert back is the database's job; proving it
      // needs a live Postgres, which these unit tests do not have.
      expect(tx.task.create).toHaveBeenCalledTimes(1);
      expect(prisma.task.create).not.toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      await expect(prisma.$transaction.mock.results[0].value).rejects.toThrow(
        'outbox insert failed',
      );
      expect(cacheManager.del).not.toHaveBeenCalled();
    });
  });

  describe('findAll', () => {
    it('returns a cached result for the default unfiltered first page without hitting the DB', async () => {
      const cached = { data: [], meta: { page: 1, limit: 10, total: 0, totalPages: 0 } };
      cacheManager.get.mockResolvedValue(cached);

      const result = await service.findAll(ownerId);

      expect(result).toBe(cached);
      expect(prisma.task.findMany).not.toHaveBeenCalled();
    });

    it('queries the DB and populates the cache on a cache miss for the default page', async () => {
      cacheManager.get.mockResolvedValue(undefined);
      const tasks = [{ id: 'task-1', userId: ownerId }];
      prisma.task.findMany.mockResolvedValue(tasks);
      prisma.task.count.mockResolvedValue(1);

      const result = await service.findAll(ownerId);

      expect(result).toEqual({ data: tasks, meta: { page: 1, limit: 10, total: 1, totalPages: 1 } });
      expect(prisma.task.findMany).toHaveBeenCalledWith({
        where: { userId: ownerId },
        skip: 0,
        take: 10,
        orderBy: { createdAt: 'desc' },
      });
      expect(cacheManager.set).toHaveBeenCalledWith(`tasks:user:${ownerId}`, result, 30000);
    });

    it('does not use the cache when filtering by status or paginating', async () => {
      prisma.task.findMany.mockResolvedValue([]);
      prisma.task.count.mockResolvedValue(0);

      await service.findAll(ownerId, TaskStatus.COMPLETED, 1, 10);

      expect(cacheManager.get).not.toHaveBeenCalled();
      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(prisma.task.findMany).toHaveBeenCalledWith({
        where: { userId: ownerId, status: TaskStatus.COMPLETED },
        skip: 0,
        take: 10,
        orderBy: { createdAt: 'desc' },
      });
    });

    it('computes skip/take correctly for a later page', async () => {
      prisma.task.findMany.mockResolvedValue([]);
      prisma.task.count.mockResolvedValue(25);

      const result = (await service.findAll(ownerId, undefined, 3, 5)) as {
        meta: { page: number; limit: number; total: number; totalPages: number };
      };

      expect(prisma.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 10, take: 5 }),
      );
      expect(result.meta).toEqual({ page: 3, limit: 5, total: 25, totalPages: 5 });
    });
  });

  describe('findOne', () => {
    it('returns the task when it exists and belongs to the caller', async () => {
      const task = { id: 'task-1', userId: ownerId };
      prisma.task.findUnique.mockResolvedValue(task);

      const result = await service.findOne('task-1', ownerId);

      expect(result).toBe(task);
    });

    it('throws NotFoundException when the task does not exist', async () => {
      prisma.task.findUnique.mockResolvedValue(null);

      await expect(service.findOne('missing', ownerId)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when the task belongs to another user', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: otherUserId });

      await expect(service.findOne('task-1', ownerId)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('update', () => {
    it('writes the update and a Kafka event in one transaction, without a completion job', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.PENDING });
      const updated = { id: 'task-1', userId: ownerId, title: 'Renamed', status: TaskStatus.PENDING };
      tx.task.update.mockResolvedValue(updated);

      const result = await service.update('task-1', ownerId, { title: 'Renamed' });

      expect(result).toBe(updated);
      expect(tx.outboxEvent.createMany).toHaveBeenCalledWith({
        data: [
          {
            channel: 'KAFKA',
            eventType: 'task.updated',
            aggregateId: 'task-1',
            payload: {
              userId: ownerId,
              taskId: 'task-1',
              title: 'Renamed',
              status: TaskStatus.PENDING,
              becameCompleted: false,
            },
          },
        ],
      });
      expect(cacheManager.del).toHaveBeenCalledWith(`tasks:user:${ownerId}`);
    });

    describe('completion', () => {
      const completed = {
        id: 'task-1',
        userId: ownerId,
        title: 'Write tests',
        status: TaskStatus.COMPLETED,
      };

      it('adds a completion job only on the PENDING -> COMPLETED transition', async () => {
        prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.PENDING });
        tx.task.updateMany.mockResolvedValue({ count: 1 });
        tx.task.findUniqueOrThrow.mockResolvedValue(completed);

        await service.update('task-1', ownerId, { status: TaskStatus.COMPLETED });

        // The transition is claimed with a conditional update inside the transaction.
        expect(tx.task.updateMany).toHaveBeenCalledWith({
          where: { id: 'task-1', status: { not: 'COMPLETED' } },
          data: { status: TaskStatus.COMPLETED },
        });
        expect(tx.task.update).not.toHaveBeenCalled();
        const rows = tx.outboxEvent.createMany.mock.calls[0][0].data;
        expect(rows.map((r: any) => `${r.channel}:${r.eventType}`)).toEqual([
          'BULLMQ:task.completed',
          'KAFKA:task.updated',
        ]);
        expect(rows[0].payload).toEqual({ userId: ownerId, taskId: 'task-1', title: 'Write tests' });
        expect(rows[1].payload).toEqual({
          userId: ownerId,
          taskId: 'task-1',
          title: 'Write tests',
          status: TaskStatus.COMPLETED,
          becameCompleted: true,
        });
      });

      it('adds no completion job when the task is already completed in the database', async () => {
        // Outside the transaction the task still looked PENDING (a stale read).
        prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.PENDING });
        tx.task.updateMany.mockResolvedValue({ count: 0 });
        tx.task.update.mockResolvedValue(completed);

        await service.update('task-1', ownerId, { status: TaskStatus.COMPLETED });

        const rows = tx.outboxEvent.createMany.mock.calls[0][0].data;
        expect(rows.map((r: any) => r.eventType)).toEqual(['task.updated']);
        expect(tx.task.update).toHaveBeenCalledWith({
          where: { id: 'task-1' },
          data: { status: TaskStatus.COMPLETED },
        });
      });

      it('emits exactly one task.completed when two requests complete the task at once', async () => {
        // What this proves: the service emits task.completed only when the
        // conditional updateMany reports count 1, and ignores count 0. It does
        // NOT prove the guarantee itself. Here the mock hands out count 1 to the
        // first caller by construction. In production the guarantee is
        // Postgres: under READ COMMITTED the second UPDATE waits for the first
        // transaction's row lock, then re-checks `status <> COMPLETED` against
        // the committed row and matches nothing. That needs a live database to
        // verify and is not covered here.
        // Both requests read PENDING before either transaction runs.
        prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.PENDING });
        let claimed = false;
        tx.task.updateMany.mockImplementation(async () => {
          if (claimed) return { count: 0 };
          claimed = true;
          return { count: 1 };
        });
        tx.task.findUniqueOrThrow.mockResolvedValue(completed);
        tx.task.update.mockResolvedValue(completed);

        await Promise.all([
          service.update('task-1', ownerId, { status: TaskStatus.COMPLETED }),
          service.update('task-1', ownerId, { status: TaskStatus.COMPLETED }),
        ]);

        const events = tx.outboxEvent.createMany.mock.calls.flatMap((call) =>
          call[0].data.map((r: any) => `${r.channel}:${r.eventType}`),
        );
        expect(events.filter((e: string) => e === 'BULLMQ:task.completed')).toHaveLength(1);
        expect(events.filter((e: string) => e === 'KAFKA:task.updated')).toHaveLength(2);
      });
    });

    it('does not add a completion job when the task was already completed', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.COMPLETED });
      tx.task.update.mockResolvedValue({
        id: 'task-1',
        userId: ownerId,
        title: 'Write tests',
        status: TaskStatus.COMPLETED,
      });

      await service.update('task-1', ownerId, { title: 'still done' });

      const rows = tx.outboxEvent.createMany.mock.calls[0][0].data;
      expect(rows.map((r: any) => r.eventType)).toEqual(['task.updated']);
    });

    it('rejects updating a task owned by someone else', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: otherUserId });

      await expect(
        service.update('task-1', ownerId, { title: 'hijack' }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('deletes the task and writes the Kafka delete event in one transaction', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId });
      tx.task.delete.mockResolvedValue({});

      const result = await service.remove('task-1', ownerId);

      expect(result).toEqual({ message: 'Task deleted successfully' });
      expect(tx.task.delete).toHaveBeenCalledWith({ where: { id: 'task-1' } });
      expect(tx.outboxEvent.createMany).toHaveBeenCalledWith({
        data: [
          {
            channel: 'KAFKA',
            eventType: 'task.deleted',
            aggregateId: 'task-1',
            payload: { userId: ownerId, taskId: 'task-1' },
          },
        ],
      });
      expect(cacheManager.del).toHaveBeenCalledWith(`tasks:user:${ownerId}`);
    });

    it('rejects deleting a task owned by someone else and does not touch the DB', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: otherUserId });

      await expect(service.remove('task-1', ownerId)).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects deleting a task that does not exist', async () => {
      prisma.task.findUnique.mockResolvedValue(null);

      await expect(service.remove('missing', ownerId)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
