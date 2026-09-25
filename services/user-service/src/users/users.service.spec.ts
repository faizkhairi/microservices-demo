import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';

describe('UsersService', () => {
  let service: UsersService;
  let prisma: {
    userProfile: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      delete: jest.Mock;
    };
  };
  let cacheManager: { get: jest.Mock; set: jest.Mock; del: jest.Mock };

  const userId = 'user-1';
  const otherUserId = 'user-2';

  beforeEach(async () => {
    prisma = {
      userProfile: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        delete: jest.fn(),
      },
    };
    cacheManager = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cacheManager },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findOne', () => {
    it('returns the cached profile without querying the DB on a cache hit', async () => {
      const cached = { userId, name: 'Cached' };
      cacheManager.get.mockResolvedValue(cached);

      const result = await service.findOne(userId);

      expect(result).toBe(cached);
      expect(prisma.userProfile.findUnique).not.toHaveBeenCalled();
    });

    it('auto-creates a profile on first access when none exists, and caches it', async () => {
      prisma.userProfile.findUnique.mockResolvedValue(null);
      const created = { userId, name: null };
      prisma.userProfile.create.mockResolvedValue(created);

      const result = await service.findOne(userId);

      expect(result).toBe(created);
      expect(prisma.userProfile.create).toHaveBeenCalledWith({ data: { userId } });
      expect(cacheManager.set).toHaveBeenCalledWith(`user:${userId}`, created, 60000);
    });

    it('populates the cache on a DB read miss for an existing profile', async () => {
      const profile = { userId, name: 'Existing' };
      prisma.userProfile.findUnique.mockResolvedValue(profile);

      const result = await service.findOne(userId);

      expect(result).toBe(profile);
      expect(prisma.userProfile.create).not.toHaveBeenCalled();
      expect(cacheManager.set).toHaveBeenCalledWith(`user:${userId}`, profile, 60000);
    });
  });

  describe('update', () => {
    it('rejects updating a profile that is not the caller’s own', async () => {
      await expect(
        service.update(otherUserId, userId, { name: 'hijack' }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('updates the profile and invalidates the cache when the owner matches', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({ userId, name: 'Old' });
      const updated = { userId, name: 'New' };
      prisma.userProfile.update.mockResolvedValue(updated);

      const result = await service.update(userId, userId, { name: 'New' });

      expect(result).toBe(updated);
      expect(cacheManager.del).toHaveBeenCalledWith(`user:${userId}`);
    });

    it('creates a profile first when updating a user with no existing profile', async () => {
      prisma.userProfile.findUnique.mockResolvedValue(null);
      prisma.userProfile.create.mockResolvedValue({ userId, name: null });
      prisma.userProfile.update.mockResolvedValue({ userId, name: 'New' });

      await service.update(userId, userId, { name: 'New' });

      expect(prisma.userProfile.create).toHaveBeenCalledWith({ data: { userId } });
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { userId },
        data: { name: 'New' },
      });
    });
  });

  describe('remove', () => {
    it('rejects deleting a profile that is not the caller’s own', async () => {
      await expect(service.remove(otherUserId, userId)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.userProfile.delete).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the profile does not exist', async () => {
      prisma.userProfile.findUnique.mockResolvedValue(null);

      await expect(service.remove(userId, userId)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('deletes the profile and invalidates the cache for the owner', async () => {
      prisma.userProfile.findUnique.mockResolvedValue({ userId });
      prisma.userProfile.delete.mockResolvedValue({});

      const result = await service.remove(userId, userId);

      expect(result).toEqual({ message: 'Profile deleted successfully' });
      expect(cacheManager.del).toHaveBeenCalledWith(`user:${userId}`);
    });
  });

  describe('findAll', () => {
    it('paginates using skip/take derived from page and limit', async () => {
      prisma.userProfile.findMany.mockResolvedValue([{ userId }]);
      prisma.userProfile.count.mockResolvedValue(21);

      const result = await service.findAll(3, 10);

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 20, take: 10 }),
      );
      expect(result.meta).toEqual({ page: 3, limit: 10, total: 21, totalPages: 3 });
    });
  });
});
