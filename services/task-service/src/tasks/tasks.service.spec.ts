import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { TasksService } from './tasks.service';
import { PrismaService } from '../prisma/prisma.service';
import { TaskQueueService } from '../queue/task-queue.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import { TaskStatus, Priority } from './dto/create-task.dto';

describe('TasksService', () => {
  let service: TasksService;
  let prisma: {
    task: {
      create: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
  };
  let taskQueue: { publishTaskCreated: jest.Mock; publishTaskCompleted: jest.Mock };
  let kafkaProducer: {
    emitTaskCreated: jest.Mock;
    emitTaskUpdated: jest.Mock;
    emitTaskDeleted: jest.Mock;
  };
  let cacheManager: { get: jest.Mock; set: jest.Mock; del: jest.Mock };

  const ownerId = 'owner-1';
  const otherUserId = 'owner-2';

  beforeEach(async () => {
    prisma = {
      task: {
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    taskQueue = {
      publishTaskCreated: jest.fn().mockResolvedValue(undefined),
      publishTaskCompleted: jest.fn().mockResolvedValue(undefined),
    };
    kafkaProducer = {
      emitTaskCreated: jest.fn().mockResolvedValue(undefined),
      emitTaskUpdated: jest.fn().mockResolvedValue(undefined),
      emitTaskDeleted: jest.fn().mockResolvedValue(undefined),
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
        { provide: TaskQueueService, useValue: taskQueue },
        { provide: KafkaProducerService, useValue: kafkaProducer },
        { provide: CACHE_MANAGER, useValue: cacheManager },
      ],
    }).compile();

    service = module.get<TasksService>(TasksService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('creates the task, queues a job, emits a kafka event, and invalidates the cache', async () => {
      const created = { id: 'task-1', userId: ownerId, title: 'Write tests', status: TaskStatus.PENDING };
      prisma.task.create.mockResolvedValue(created);

      const result = await service.create(ownerId, {
        title: 'Write tests',
        priority: Priority.MEDIUM,
      });

      expect(result).toBe(created);
      expect(prisma.task.create).toHaveBeenCalledWith({
        data: { userId: ownerId, title: 'Write tests', priority: Priority.MEDIUM },
      });
      expect(taskQueue.publishTaskCreated).toHaveBeenCalledWith(ownerId, 'task-1', 'Write tests');
      expect(kafkaProducer.emitTaskCreated).toHaveBeenCalledWith({
        userId: ownerId,
        taskId: 'task-1',
        title: 'Write tests',
      });
      expect(cacheManager.del).toHaveBeenCalledWith(`tasks:user:${ownerId}`);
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
    it('updates the task, invalidates cache, and always emits a kafka update event', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.PENDING });
      const updated = { id: 'task-1', userId: ownerId, title: 'Renamed', status: TaskStatus.PENDING };
      prisma.task.update.mockResolvedValue(updated);

      const result = await service.update('task-1', ownerId, { title: 'Renamed' });

      expect(result).toBe(updated);
      expect(taskQueue.publishTaskCompleted).not.toHaveBeenCalled();
      expect(kafkaProducer.emitTaskUpdated).toHaveBeenCalledWith({
        userId: ownerId,
        taskId: 'task-1',
        title: 'Renamed',
        status: TaskStatus.PENDING,
      });
      expect(cacheManager.del).toHaveBeenCalledWith(`tasks:user:${ownerId}`);
    });

    it('publishes a completion job only on the PENDING -> COMPLETED transition', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.PENDING });
      prisma.task.update.mockResolvedValue({
        id: 'task-1',
        userId: ownerId,
        title: 'Write tests',
        status: TaskStatus.COMPLETED,
      });

      await service.update('task-1', ownerId, { status: TaskStatus.COMPLETED });

      expect(taskQueue.publishTaskCompleted).toHaveBeenCalledWith(ownerId, 'task-1', 'Write tests');
    });

    it('does not publish a completion job when the task was already completed', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId, status: TaskStatus.COMPLETED });
      prisma.task.update.mockResolvedValue({
        id: 'task-1',
        userId: ownerId,
        title: 'Write tests',
        status: TaskStatus.COMPLETED,
      });

      await service.update('task-1', ownerId, { title: 'still done' });

      expect(taskQueue.publishTaskCompleted).not.toHaveBeenCalled();
    });

    it('rejects updating a task owned by someone else', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: otherUserId });

      await expect(
        service.update('task-1', ownerId, { title: 'hijack' }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.task.update).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('deletes the task, emits a kafka delete event, and invalidates the cache', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: ownerId });
      prisma.task.delete.mockResolvedValue({});

      const result = await service.remove('task-1', ownerId);

      expect(result).toEqual({ message: 'Task deleted successfully' });
      expect(prisma.task.delete).toHaveBeenCalledWith({ where: { id: 'task-1' } });
      expect(kafkaProducer.emitTaskDeleted).toHaveBeenCalledWith({ userId: ownerId, taskId: 'task-1' });
      expect(cacheManager.del).toHaveBeenCalledWith(`tasks:user:${ownerId}`);
    });

    it('rejects deleting a task owned by someone else and does not touch the DB', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 'task-1', userId: otherUserId });

      await expect(service.remove('task-1', ownerId)).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.task.delete).not.toHaveBeenCalled();
    });

    it('rejects deleting a task that does not exist', async () => {
      prisma.task.findUnique.mockResolvedValue(null);

      await expect(service.remove('missing', ownerId)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
