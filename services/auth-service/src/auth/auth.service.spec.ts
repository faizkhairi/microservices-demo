import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConflictException, Logger, UnauthorizedException, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AuthService', () => {
  const jwtService = new JwtService({ secret: 'test-secret' });
  const signRefresh = (claims: Record<string, unknown> = {}) =>
    jwtService.sign({ sub: 'user-1', email: 'user@example.com', typ: 'refresh', ...claims }, { expiresIn: '7d', issuer: 'auth-service' });
  let service: AuthService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      create: jest.Mock;
    };
    refreshToken: {
      findUnique: jest.Mock;
      create: jest.Mock;
      delete: jest.Mock;
      deleteMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      refreshToken: {
        findUnique: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: JwtService,
          useValue: jwtService,
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
    // Spies on Logger.prototype must not survive a failed assertion.
    jest.restoreAllMocks();
  });

  describe('register', () => {
    it('hashes the password and creates a new user when the email is free', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockImplementation(({ data }) =>
        Promise.resolve({
          id: 'user-1',
          email: data.email,
          createdAt: new Date('2026-01-01'),
        }),
      );

      const result = await service.register({
        email: 'new@example.com',
        password: 'plaintext-password',
      });

      expect(prisma.user.create).toHaveBeenCalledTimes(1);
      const createArgs = prisma.user.create.mock.calls[0][0];
      expect(createArgs.data.email).toBe('new@example.com');
      // The password must be hashed, never stored in plaintext.
      expect(createArgs.data.password).not.toBe('plaintext-password');
      expect(await bcrypt.compare('plaintext-password', createArgs.data.password)).toBe(true);

      expect(result.user.email).toBe('new@example.com');
      expect(result.message).toBe('User registered successfully');
    });

    it('rejects registration when the email is already taken', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: 'existing', email: 'taken@example.com' });

      await expect(
        service.register({ email: 'taken@example.com', password: 'whatever' }),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(prisma.user.create).not.toHaveBeenCalled();
    });
  });

  describe('login', () => {
    const rawPassword = 'correct-horse-battery-staple';

    it('returns tokens and issues a verifiable JWT for valid credentials', async () => {
      const hashed = await bcrypt.hash(rawPassword, 10);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      prisma.refreshToken.create.mockResolvedValue({});

      const result = await service.login({
        email: 'user@example.com',
        password: rawPassword,
      });

      expect(result.message).toBe('Login successful');
      expect(result.user).toEqual({ id: 'user-1', email: 'user@example.com' });
      expect(typeof result.accessToken).toBe('string');
      expect(typeof result.refreshToken).toBe('string');

      // The JWT itself must round-trip: it was issued with the same secret
      // used to verify it, and carries the expected claims.
      const jwt = new JwtService({ secret: 'test-secret' });
      const decoded = jwt.verify(result.accessToken) as { sub: string; email: string; iss: string };
      expect(decoded.sub).toBe('user-1');
      expect(decoded.email).toBe('user@example.com');
      expect(decoded.iss).toBe('auth-service');

      // User access tokens carry no typ claim; refresh tokens are marked.
      expect(decoded).not.toHaveProperty('typ');
      const refreshDecoded = jwt.verify(result.refreshToken) as { typ?: string; iss?: string };
      expect(refreshDecoded.typ).toBe('refresh');
      expect(refreshDecoded.iss).toBe('auth-service');

      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
      const storedToken = prisma.refreshToken.create.mock.calls[0][0].data.token;
      expect(storedToken).toBe(result.refreshToken);
    });

    it('derives the stored expiry from the refresh token exp claim, not a fixed 7 days', async () => {
      const hashed = await bcrypt.hash(rawPassword, 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      prisma.refreshToken.create.mockResolvedValue({});
      const saved = process.env.REFRESH_TOKEN_EXPIRES_IN;
      process.env.REFRESH_TOKEN_EXPIRES_IN = '1h';

      try {
        const result = await service.login({ email: 'user@example.com', password: rawPassword });

        const { exp } = jwtService.decode(result.refreshToken) as { exp: number };
        const stored = prisma.refreshToken.create.mock.calls[0][0].data.expiresAt as Date;
        expect(stored.getTime()).toBe(exp * 1000);
        // One hour, not the old hardcoded seven days.
        expect(stored.getTime() - Date.now()).toBeLessThan(2 * 60 * 60 * 1000);
      } finally {
        if (saved === undefined) delete process.env.REFRESH_TOKEN_EXPIRES_IN;
        else process.env.REFRESH_TOKEN_EXPIRES_IN = saved;
      }
    });

    it("purges the user's expired refresh rows on a successful login", async () => {
      const hashed = await bcrypt.hash(rawPassword, 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      prisma.refreshToken.create.mockResolvedValue({});
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 3 });

      await service.login({ email: 'user@example.com', password: rawPassword });

      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledTimes(1);
      const where = prisma.refreshToken.deleteMany.mock.calls[0][0].where;
      expect(where.userId).toBe('user-1');
      expect(where.expiresAt.lt).toBeInstanceOf(Date);
      expect(where.expiresAt.lt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('does not purge anything when the login fails', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.login({ email: 'ghost@example.com', password: 'anything' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    });

    it('issues different tokens on every login, even within the same second', async () => {
      const hashed = await bcrypt.hash(rawPassword, 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      prisma.refreshToken.create.mockResolvedValue({});
      // Freeze the clock so both logins get the same iat and exp.
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);

      try {
        const first = await service.login({ email: 'user@example.com', password: rawPassword });
        const second = await service.login({ email: 'user@example.com', password: rawPassword });

        expect(second.refreshToken).not.toBe(first.refreshToken);
        expect(second.accessToken).not.toBe(first.accessToken);
      } finally {
        now.mockRestore();
      }
    });

    it('rejects login when the user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.login({ email: 'ghost@example.com', password: 'anything' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('rejects login when the password does not match', async () => {
      const hashed = await bcrypt.hash(rawPassword, 10);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });

      await expect(
        service.login({ email: 'user@example.com', password: 'wrong-password' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('refreshTokens', () => {
    const user = { id: 'user-1', email: 'user@example.com' };
    const rowFor = (token: string, overrides: Record<string, unknown> = {}) => ({
      id: 'rt-1',
      token,
      expiresAt: new Date(Date.now() + 60_000),
      user,
      ...overrides,
    });

    it('rotates inside a transaction: consumes the old row, then issues new tokens', async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});

      const result = await service.refreshTokens(oldToken);

      expect(result.message).toBe('Token refreshed successfully');
      expect(typeof result.accessToken).toBe('string');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { id: 'rt-1', token: oldToken },
      });
      expect(prisma.refreshToken.delete).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    });

    it("purges the user's expired rows as part of a successful rotation", async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});

      await service.refreshTokens(oldToken);

      const purge = prisma.refreshToken.deleteMany.mock.calls
        .map(([arg]) => arg.where)
        .find((where) => where.expiresAt);
      expect(purge.userId).toBe('user-1');
      expect(purge.expiresAt.lt).toBeInstanceOf(Date);
    });

    it('answers 401 and issues nothing when another request consumed the row first, logging at debug only', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation();
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 0 });

      await expect(service.refreshTokens(oldToken)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledTimes(1);
      expect(String(debug.mock.calls[0][0])).toContain('user-1');
      expect(String(debug.mock.calls[0][0])).not.toContain(oldToken);
    });

    it('answers a genuine refresh token with no row with 401, logs a warning and revokes nothing', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      const token = signRefresh();

      await expect(service.refreshTokens(token)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toBe(
        'Refresh token not found for user user-1 (reused, logged out or replayed)',
      );
      expect(message).not.toContain(token);
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.delete).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('rejects an access token (no typ claim) even if its string is in the database', async () => {
      const accessToken = jwtService.sign(
        { sub: 'user-1', email: 'user@example.com' },
        { issuer: 'auth-service' },
      );
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(accessToken));

      await expect(service.refreshTokens(accessToken)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it.each([
      ['another issuer', { issuer: 'someone-else' }],
      ['no issuer', {}],
    ])('rejects a refresh token with %s even when its string is stored', async (_label, opts) => {
      const token = jwtService.sign(
        { sub: 'user-1', email: 'user@example.com', typ: 'refresh' },
        { expiresIn: '7d', ...opts },
      );
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(token));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });

      await expect(service.refreshTokens(token)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('rejects a service token even when its string is stored as a refresh token', async () => {
      // Same secret, valid signature and expiry, and a row that matches, so
      // only the typ check can reject it. A DB miss must not be what saves us.
      const serviceToken = jwtService.sign(
        { sub: 'user-1', email: 'user@example.com', typ: 'service' },
        { expiresIn: '7d', issuer: 'auth-service' },
      );
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(serviceToken));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });

      await expect(service.refreshTokens(serviceToken)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('rejects a token that is not a JWT even when its string is stored as a refresh token', async () => {
      // Only the signature check can reject this one.
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor('not-a-jwt'));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });

      await expect(service.refreshTokens('not-a-jwt')).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('consumes and rejects a refresh token whose stored expiry has passed', async () => {
      const expiredToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(
        rowFor(expiredToken, { id: 'rt-expired', expiresAt: new Date(Date.now() - 60_000) }),
      );
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });

      await expect(service.refreshTokens(expiredToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { id: 'rt-expired', token: expiredToken },
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('deletes the refresh token by its value', async () => {
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });

      const result = await service.logout('tok');

      expect(result.message).toBe('Logout successful');
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { token: 'tok' } });
      expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
      expect(prisma.refreshToken.delete).not.toHaveBeenCalled();
    });

    it.each([0, 1])('succeeds when the delete removed %i rows (no existence oracle)', async (count) => {
      prisma.refreshToken.deleteMany.mockResolvedValue({ count });

      await expect(service.logout('whatever')).resolves.toEqual({ message: 'Logout successful' });
    });
  });

  describe('me', () => {
    it('returns the user profile when found', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-02'),
      });

      const result = await service.me('user-1');

      expect(result.id).toBe('user-1');
      expect(result.email).toBe('user@example.com');
    });

    it('throws NotFoundException when the user no longer exists', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.me('missing-user')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
