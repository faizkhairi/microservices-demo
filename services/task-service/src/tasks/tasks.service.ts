import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { TaskStatus as DbTaskStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  taskCreatedEvents,
  taskDeletedEvents,
  taskUpdatedEvents,
  withTraceContext,
} from '../outbox/outbox-events';
import { CreateTaskDto, TaskStatus } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';

@Injectable()
export class TasksService {
  constructor(
    private prisma: PrismaService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
  ) {}

  /**
   * Create a new task
   */
  async create(userId: string, createTaskDto: CreateTaskDto) {
    // The task and its outbox events commit together or not at all. The relay
    // publishes the events afterwards (see OutboxRelayService).
    const task = await this.prisma.$transaction(async (tx) => {
      const created = await tx.task.create({
        data: {
          userId,
          ...createTaskDto,
        },
      });
      await tx.outboxEvent.createMany({
        data: withTraceContext(taskCreatedEvents(created)),
      });
      return created;
    });

    // Invalidate user task list cache after creation
    await this.cacheManager.del(`tasks:user:${userId}`);

    return task;
  }

  /**
   * Get all tasks for a user with filtering and pagination
   */
  async findAll(
    userId: string,
    status?: TaskStatus,
    page: number = 1,
    limit: number = 10,
  ) {
    // Only cache unfiltered first-page requests to avoid cache explosion
    const cacheKey = `tasks:user:${userId}`;
    if (!status && page === 1 && limit === 10) {
      const cached = await this.cacheManager.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const skip = (page - 1) * limit;

    const where: any = { userId };
    if (status) {
      where.status = status;
    }

    const [tasks, total] = await Promise.all([
      this.prisma.task.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.task.count({ where }),
    ]);

    const result = {
      data: tasks,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };

    // Populate cache for default list request
    if (!status && page === 1 && limit === 10) {
      await this.cacheManager.set(cacheKey, result, 30000);
    }

    return result;
  }

  /**
   * Get a single task by ID
   */
  async findOne(id: string, userId: string) {
    const task = await this.prisma.task.findUnique({
      where: { id },
    });

    if (!task) {
      throw new NotFoundException('Task not found');
    }

    // Check ownership
    if (task.userId !== userId) {
      throw new ForbiddenException('You can only access your own tasks');
    }

    return task;
  }

  /**
   * Update a task
   */
  async update(id: string, userId: string, updateTaskDto: UpdateTaskDto) {
    await this.findOne(id, userId); // ownership check

    const isNowCompleted = updateTaskDto.status === TaskStatus.COMPLETED;

    const updatedTask = await this.prisma.$transaction(async (tx) => {
      // Whether this request completes the task is decided inside the
      // transaction, with a conditional update: it only matches a row that is
      // not completed yet. Two concurrent completions both read PENDING outside,
      // but the second blocks on the row lock, re-checks the condition and
      // matches nothing, so only one of them emits task.completed.
      let becameCompleted = false;
      if (isNowCompleted) {
        const claim = await tx.task.updateMany({
          where: { id, status: { not: DbTaskStatus.COMPLETED } },
          data: updateTaskDto,
        });
        becameCompleted = claim.count === 1;
      }
      const updated = becameCompleted
        ? await tx.task.findUniqueOrThrow({ where: { id } })
        : await tx.task.update({ where: { id }, data: updateTaskDto });
      await tx.outboxEvent.createMany({
        data: withTraceContext(
          taskUpdatedEvents(updated, becameCompleted),
        ),
      });
      return updated;
    });

    // Invalidate user task list cache after update
    await this.cacheManager.del(`tasks:user:${userId}`);

    return updatedTask;
  }

  /**
   * Delete a task
   */
  async remove(id: string, userId: string) {
    await this.findOne(id, userId); // Check ownership

    await this.prisma.$transaction(async (tx) => {
      await tx.task.delete({ where: { id } });
      await tx.outboxEvent.createMany({
        data: withTraceContext(taskDeletedEvents({ id, userId })),
      });
    });

    // Invalidate user task list cache after deletion
    await this.cacheManager.del(`tasks:user:${userId}`);

    return {
      message: 'Task deleted successfully',
    };
  }
}
