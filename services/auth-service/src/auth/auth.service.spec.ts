import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import {
  ConflictException,
  Logger,
  UnauthorizedException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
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
      updateMany: jest.Mock;
    };
    $transaction: jest.Mock;
    $executeRaw: jest.Mock;
  };

  const sha = (token: string) => createHash('sha256').update(token).digest('hex');
  /** The SQL text of a tagged-template call such as $executeRaw`...`. */
  const sqlOf = (call: unknown[]) => (call[0] as string[]).join('?');
  /** Waits for the background purge, if one is running. */
  const purgeDone = async () => {
    await service['purgeInFlight'];
  };
  /** The purge's DELETE statements among the raw calls. */
  const deleteCalls = () =>
    prisma.$executeRaw.mock.calls.filter((call) => sqlOf(call).includes('DELETE FROM'));
  /** Interactive transactions (a callback), as opposed to the purge's statement batch. */
  const interactiveTransactions = () =>
    prisma.$transaction.mock.calls.filter(([arg]) => typeof arg === 'function');
  /** Make every DELETE answer with `deleted` rows (or the given promise); other raw SQL answers 0. */
  const deleteAnswers = (answer: () => Promise<number>) =>
    prisma.$executeRaw.mockImplementation((strings: string[]) =>
      strings.join('?').includes('DELETE FROM') ? answer() : Promise.resolve(0),
    );
  /** A promise settled from outside, to hold a statement open. */
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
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
        updateMany: jest.fn(),
      },
      $transaction: jest.fn((fn: ((tx: unknown) => unknown) | Promise<unknown>[]) =>
        Array.isArray(fn) ? Promise.all(fn) : fn(prisma),
      ),
      // Lock settings, the advisory lock and the purge all go through here; 0 rows deleted.
      $executeRaw: jest.fn().mockResolvedValue(0),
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
      // Only the SHA-256 hash is stored, never the token the caller received.
      const storedToken = prisma.refreshToken.create.mock.calls[0][0].data.token;
      expect(storedToken).not.toBe(result.refreshToken);
      expect(storedToken).toBe(sha(result.refreshToken));
      expect(storedToken).toMatch(/^[0-9a-f]{64}$/);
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

    const loginUser = async () => {
      const hashed = await bcrypt.hash(rawPassword, 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      prisma.refreshToken.create.mockResolvedValue({});
    };

    it('purges expired refresh rows of every user after the login, as one batched statement outside any transaction', async () => {
      await loginUser();

      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();

      // Not a Prisma deleteMany inside the request: one raw, limited statement.
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(interactiveTransactions()).toHaveLength(0);
      expect(deleteCalls()).toHaveLength(1);
      const sql = sqlOf(deleteCalls()[0]);
      expect(sql).toContain('DELETE FROM "refresh_tokens"');
      expect(sql).toContain('LIMIT');
      // Every user's rows, not only the one logging in.
      expect(sql).not.toContain('userId');
      expect(deleteCalls()[0][1]).toBe(1000);
      // The purge runs after the new token row is written.
      expect(prisma.refreshToken.create.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[0],
      );
    });

    it('bounds each purge batch: a 5 second statement_timeout and the DELETE run in one batch transaction, in that order', async () => {
      await loginUser();

      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();

      const batches = prisma.$transaction.mock.calls.filter(([arg]) => Array.isArray(arg));
      expect(batches).toHaveLength(1);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
      const [setStatementTimeout, del] = prisma.$executeRaw.mock.calls;
      expect(sqlOf(setStatementTimeout)).toBe(`SET LOCAL statement_timeout = '5s'`);
      expect(sqlOf(del)).toContain('DELETE FROM "refresh_tokens"');
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[1],
      );
      // Both statements are the batch the transaction runs.
      expect(batches[0][0]).toHaveLength(2);
    });

    it('purge statement: skips locked rows, keeps a one minute margin after expiry, and takes the oldest rows first', async () => {
      await loginUser();

      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();

      const sql = sqlOf(deleteCalls()[0]).replace(/\s+/g, ' ');
      // A row locked by a family delete is skipped, never waited for.
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      // Database clock skew cannot purge a row whose JWT still verifies.
      expect(sql).toContain(`"expiresAt" < (now() AT TIME ZONE 'UTC') - interval '1 minute'`);
      expect(sql).toContain('ORDER BY "expiresAt" LIMIT ?');
      // The lock clause comes last in the subquery, after ORDER BY and LIMIT.
      expect(sql.indexOf('LIMIT')).toBeLessThan(sql.indexOf('FOR UPDATE SKIP LOCKED'));
      // The batch size is a bound parameter, not text in the statement.
      expect(deleteCalls()[0]).toHaveLength(2);
    });

    it('purges in batches while a full batch comes back, at most 5 per request', async () => {
      await loginUser();
      deleteAnswers(async () => 1000);

      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();
      expect(deleteCalls()).toHaveLength(5);

      prisma.$executeRaw.mockReset();
      let answers = 0;
      deleteAnswers(async () => (answers++ === 0 ? 1000 : 7));
      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();
      expect(deleteCalls()).toHaveLength(2);
    });

    it('a failing purge never fails the login and is logged as a warning', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      await loginUser();
      deleteAnswers(async () => {
        throw new Error('deadlock detected');
      });

      const result = await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();

      expect(result.message).toBe('Login successful');
      expect(typeof result.refreshToken).toBe('string');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('purge failed');
      expect(String(warn.mock.calls[0][0])).toContain('deadlock detected');
      // The failure clears the guard: the next login starts a purge again.
      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();
      expect(deleteCalls()).toHaveLength(2);
    });

    it('a logger that throws while the purge reports its failure causes no unhandled rejection, and the guard is cleared', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
          throw new Error('logger is broken');
        });
        await loginUser();
        deleteAnswers(async () => {
          throw new Error('deadlock detected');
        });

        const result = await service.login({ email: 'user@example.com', password: rawPassword });
        const inFlight = service['purgeInFlight'];
        expect(inFlight).not.toBeNull();
        // The chain resolves even though the logger threw inside the purge.
        await expect(inFlight).resolves.toBeUndefined();
        // Give Node the chance to report an unhandled rejection.
        await new Promise((resolve) => setImmediate(resolve));

        expect(result.message).toBe('Login successful');
        expect(service['purgeInFlight']).toBeNull();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('does not wait for the purge: the login resolves while the purge statement is still open', async () => {
      await loginUser();
      const statement = deferred<number>();
      deleteAnswers(() => statement.promise);

      const result = await service.login({ email: 'user@example.com', password: rawPassword });

      // The login has answered, and the purge has started but not finished.
      expect(result.message).toBe('Login successful');
      expect(deleteCalls()).toHaveLength(1);
      expect(service['purgeInFlight']).not.toBeNull();

      statement.resolve(0);
      await purgeDone();
      expect(service['purgeInFlight']).toBeNull();
    });

    it('does not start a second purge while one is in flight, and starts again once it finished', async () => {
      await loginUser();
      const statement = deferred<number>();
      deleteAnswers(() => statement.promise);

      await service.login({ email: 'user@example.com', password: rawPassword });
      await service.login({ email: 'user@example.com', password: rawPassword });
      await service.login({ email: 'user@example.com', password: rawPassword });

      expect(deleteCalls()).toHaveLength(1);

      statement.resolve(0);
      await purgeDone();
      deleteAnswers(async () => 0);
      await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();
      expect(deleteCalls()).toHaveLength(2);
    });

    it('starts a new family on login: the row is created without a familyId, so the database default applies', async () => {
      const hashed = await bcrypt.hash(rawPassword, 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      prisma.refreshToken.create.mockResolvedValue({});
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 0 });

      await service.login({ email: 'user@example.com', password: rawPassword });

      expect(prisma.refreshToken.create.mock.calls[0][0].data.familyId).toBeUndefined();
    });

    it('does not purge anything when the login fails', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.login({ email: 'ghost@example.com', password: 'anything' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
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

    it('signs the access token and the refresh token with a jwtid on login and on rotation (the stored hash relies on the jti)', async () => {
      await loginUser();
      const sign = jest.spyOn(jwtService, 'sign');
      const jtiPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

      const login = await service.login({ email: 'user@example.com', password: rawPassword });
      await purgeDone();

      expect(sign).toHaveBeenCalledTimes(2);
      sign.mock.calls.forEach(([, options]) => {
        expect(typeof (options as { jwtid?: string }).jwtid).toBe('string');
        expect((options as { jwtid: string }).jwtid).toMatch(jtiPattern);
      });
      const jtis = [login.accessToken, login.refreshToken].map(
        (token) => (jwtService.decode(token) as { jti?: string }).jti,
      );
      jtis.forEach((jti) => expect(jti).toMatch(jtiPattern));
      expect(jtis[0]).not.toBe(jtis[1]);

      // Rotation signs through the same path.
      sign.mockClear();
      prisma.refreshToken.findUnique.mockResolvedValue({
        id: 'rt-1',
        familyId: 'fam-1',
        rotatedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        user: { id: 'user-1', email: 'user@example.com' },
      });
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      const rotated = await service.refreshTokens(login.refreshToken);
      await purgeDone();

      expect(sign).toHaveBeenCalledTimes(2);
      sign.mock.calls.forEach(([, options]) => {
        expect((options as { jwtid: string }).jwtid).toMatch(jtiPattern);
      });
      [rotated.accessToken, rotated.refreshToken].forEach((token) =>
        expect((jwtService.decode(token) as { jti?: string }).jti).toMatch(jtiPattern),
      );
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
      familyId: 'fam-1',
      rotatedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      user,
      ...overrides,
    });

    it('rotates inside a transaction: marks the old row rotated, then issues a new token in its family', async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});

      const result = await service.refreshTokens(oldToken);

      expect(result.message).toBe('Token refreshed successfully');
      expect(typeof result.accessToken).toBe('string');
      expect(interactiveTransactions()).toHaveLength(1);
      // The old row is marked, not deleted, and only while still unrotated.
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'rt-1', rotatedAt: null },
        data: { rotatedAt: expect.any(Date) },
      });
      expect(prisma.refreshToken.delete).not.toHaveBeenCalled();
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalledWith({
        where: { id: 'rt-1', token: oldToken },
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
      expect(prisma.refreshToken.create.mock.calls[0][0].data.familyId).toBe('fam-1');
      // The lock names the family and is taken before the rotation writes.
      expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toBe(`SET LOCAL lock_timeout = '2s'`);
      expect(sqlOf(prisma.$executeRaw.mock.calls[1])).toContain('pg_advisory_xact_lock');
      expect(prisma.$executeRaw.mock.calls[1][1]).toBe('fam-1');
      // The limit is put back as soon as the lock is held, so it applies to
      // the advisory wait only and not to the row writes that follow.
      expect(sqlOf(prisma.$executeRaw.mock.calls[2])).toBe('SET LOCAL lock_timeout = DEFAULT');
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[1],
      );
      expect(prisma.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[2],
      );
      expect(prisma.$executeRaw.mock.invocationCallOrder[2]).toBeLessThan(
        prisma.refreshToken.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('purges expired rows of every user after a successful rotation has committed, not inside it', async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});
      // Remember whether the transaction had already resolved when the purge ran.
      let committed = false;
      let committedAtPurge: boolean | undefined;
      prisma.$transaction.mockImplementation(async (fn: ((tx: unknown) => unknown) | Promise<unknown>[]) => {
        // The purge's statement batch is not the refresh transaction.
        if (Array.isArray(fn)) return Promise.all(fn);
        const result = await fn(prisma);
        committed = true;
        return result;
      });
      prisma.$executeRaw.mockImplementation(async (strings: string[]) => {
        if (strings.join('?').includes('DELETE FROM "refresh_tokens"')) committedAtPurge = committed;
        return 0;
      });

      await service.refreshTokens(oldToken);
      await purgeDone();

      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(committedAtPurge).toBe(true);
      const purge = prisma.$executeRaw.mock.calls.find((call) =>
        sqlOf(call).includes('DELETE FROM "refresh_tokens"'),
      );
      expect(sqlOf(purge as unknown[])).not.toContain('userId');
    });

    it('a failing purge never fails a refresh', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});
      prisma.$executeRaw.mockImplementation(async (strings: string[]) => {
        if (strings.join('?').includes('DELETE FROM')) throw new Error('canceling statement');
        return 0;
      });

      const result = await service.refreshTokens(oldToken);
      await purgeDone();

      expect(result.message).toBe('Token refreshed successfully');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('purge failed');
    });

    it('does not wait for the purge, and a second refresh while one is in flight starts no other', async () => {
      const statement = deferred<number>();
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});
      const first = signRefresh({ jti: 'a' });
      const second = signRefresh({ jti: 'b' });
      prisma.refreshToken.findUnique.mockImplementation(async ({ where }: { where: { token?: string } }) =>
        rowFor(where.token === sha(first) ? first : second),
      );
      // The advisory lock statements resolve; the purge statement stays open.
      prisma.$executeRaw.mockImplementation((strings: string[]) =>
        strings.join('?').includes('DELETE FROM') ? statement.promise : Promise.resolve(0),
      );

      const one = await service.refreshTokens(first);
      const two = await service.refreshTokens(second);

      // Both refreshes answered while the purge statement was still open.
      expect(one.message).toBe('Token refreshed successfully');
      expect(two.message).toBe('Token refreshed successfully');
      const purges = prisma.$executeRaw.mock.calls.filter((call) => sqlOf(call).includes('DELETE FROM'));
      expect(purges).toHaveLength(1);

      statement.resolve(0);
      await purgeDone();
    });

    it('does not start a purge when the refresh is refused', async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken, { rotatedAt: new Date() }));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 1 });
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await expect(service.refreshTokens(oldToken)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(service['purgeInFlight']).toBeNull();
      const purges = prisma.$executeRaw.mock.calls.filter((call) => sqlOf(call).includes('DELETE FROM'));
      expect(purges).toHaveLength(0);
    });

    it('looks the row up by the SHA-256 hash of the token, never the token itself', async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.create.mockResolvedValue({});

      await service.refreshTokens(oldToken);

      const firstLookup = prisma.refreshToken.findUnique.mock.calls[0][0];
      expect(firstLookup.where).toEqual({ token: sha(oldToken) });
      expect(JSON.stringify(prisma.refreshToken.findUnique.mock.calls)).not.toContain(oldToken);
      expect(prisma.refreshToken.create.mock.calls[0][0].data.token).toMatch(/^[0-9a-f]{64}$/);
    });

    it('treats a lost race as reuse: revokes the family, warns and answers 401', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 2 });

      await expect(service.refreshTokens(oldToken)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { familyId: 'fam-1' },
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('user-1');
      expect(String(warn.mock.calls[0][0])).toContain('fam-1');
      expect(String(warn.mock.calls[0][0])).not.toContain(oldToken);
    });

    it('adds the client address and user agent to the reuse warning, never the token or its hash', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken, { rotatedAt: new Date() }));
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 2 });

      await expect(
        service.refreshTokens(oldToken, { ip: '203.0.113.9', userAgent: 'demo-agent/1.0' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('Refresh token reuse for user user-1');
      expect(message).toContain('fam-1');
      expect(message).toContain('203.0.113.9');
      expect(message).toContain('demo-agent/1.0');
      expect(message).not.toContain(oldToken);
      expect(message).not.toContain(sha(oldToken));
    });

    it('adds the client address and user agent to the not-found warning', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      const token = signRefresh();

      await expect(
        service.refreshTokens(token, { ip: '203.0.113.9', userAgent: 'demo-agent/1.0' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('Refresh token not found for user user-1');
      expect(message).toContain('203.0.113.9');
      expect(message).toContain('demo-agent/1.0');
      expect(message).not.toContain(token);
      expect(message).not.toContain(sha(token));
    });

    it('keeps a hostile user agent on one log line and caps its length', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      const lineBreak = String.fromCharCode(10, 13);
      const hostile = 'x' + lineBreak + 'WARN forged line ' + 'y'.repeat(500);

      await expect(
        service.refreshTokens(signRefresh(), { ip: undefined, userAgent: hostile }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      const message = String(warn.mock.calls[0][0]);
      expect(message).not.toContain(String.fromCharCode(10));
      expect(message).not.toContain(String.fromCharCode(13));
      expect(message).toContain('ip "unknown"');
      expect(message.length).toBeLessThan(400);
    });

    it('renders the client values as JSON strings: a quote in the user agent cannot close the field and forge another', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      const forged = 'x"), ip 1.2.3.4, user agent "y';

      await expect(
        service.refreshTokens(signRefresh(), { ip: '203.0.113.9', userAgent: forged }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain(`(ip "203.0.113.9", user agent ${JSON.stringify(forged)})`);
      // The quotes of the forged value are escaped, so the line holds exactly
      // one unescaped pair per field.
      expect(message).toContain('user agent "x\\"), ip 1.2.3.4, user agent \\"y")');
      expect(message.match(/(^|[^\\])"/g)).toHaveLength(4);
    });

    it.each([
      ['U+2028 line separator', '\u2028'],
      ['U+2029 paragraph separator', '\u2029'],
      ['U+0085 next line (C1)', '\u0085'],
      ['U+009F (C1)', '\u009f'],
      ['U+200B zero width space', '\u200b'],
      ['U+202E right-to-left override', '\u202e'],
      ['U+2066 left-to-right isolate', '\u2066'],
      ['U+FEFF byte order mark', '\ufeff'],
      ['U+00AD soft hyphen', '\u00ad'],
      ['U+061C Arabic letter mark', '\u061c'],
      ['U+2060 word joiner', '\u2060'],
      ['U+206F nominal digit shapes', '\u206f'],
    ])('replaces %s in the user agent with a space', async (_label, separator) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(
        service.refreshTokens(signRefresh(), { ip: '203.0.113.9', userAgent: `a${separator}WARN forged` }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('user agent "a WARN forged"');
      expect(message).not.toContain(separator);
    });

    it('answers a genuine refresh token with no row with 401, logs a warning and revokes nothing', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      const token = signRefresh();

      await expect(service.refreshTokens(token)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toBe(
        'Refresh token not found for user user-1 (logged out or revoked)',
      );
      expect(message).not.toContain(token);
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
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

    it('defensive branch: a row whose stored expiry has passed while its JWT still verifies gets the same 401 as any refresh failure, unmarked and with nothing issued', async () => {
      const expiredToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(
        rowFor(expiredToken, { id: 'rt-expired', expiresAt: new Date(Date.now() - 60_000) }),
      );

      await expect(service.refreshTokens(expiredToken)).rejects.toThrow('Invalid refresh token');
      await expect(service.refreshTokens(expiredToken)).rejects.not.toThrow(/expired/i);

      // An expired row is never marked rotated; the purge removes it.
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('deletes the family of a known refresh token, looked up by hash, under the family lock', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1' });
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 2 });

      const result = await service.logout('tok');

      expect(result.message).toBe('Logout successful');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith({
        where: { token: sha('tok') },
        select: { familyId: true },
      });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { familyId: 'fam-1' },
      });
      expect(prisma.refreshToken.delete).not.toHaveBeenCalled();
      // The lock names the family and is taken before the delete.
      expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toBe(`SET LOCAL lock_timeout = '2s'`);
      expect(sqlOf(prisma.$executeRaw.mock.calls[1])).toContain('pg_advisory_xact_lock');
      expect(prisma.$executeRaw.mock.calls[1][1]).toBe('fam-1');
      // The limit is put back as soon as the lock is held, so it applies to
      // the advisory wait only and not to the row writes that follow.
      expect(sqlOf(prisma.$executeRaw.mock.calls[2])).toBe('SET LOCAL lock_timeout = DEFAULT');
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[1],
      );
      expect(prisma.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[2],
      );
      expect(prisma.$executeRaw.mock.invocationCallOrder[2]).toBeLessThan(
        prisma.refreshToken.deleteMany.mock.invocationCallOrder[0],
      );
    });

    describe('a family lock wait that times out', () => {
      const lockTimeout = () =>
        new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `55P03`.', {
          code: 'P2010',
          clientVersion: 'test',
          meta: { code: '55P03', message: 'ERROR: canceling statement due to lock timeout' },
        });
      const failLock = (error: unknown) =>
        prisma.$executeRaw.mockImplementation(async (strings: string[]) => {
          if (strings.join('?').includes('pg_advisory_xact_lock')) throw error;
          return 0;
        });

      it('answers logout with 409 and deletes nothing', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1' });
        failLock(lockTimeout());

        const error = await service.logout('tok').catch((err) => err);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error.getStatus()).toBe(409);
        expect(error.message).toBe('Logout already in progress, retry');

        expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
        expect(String(warn.mock.calls[0][0])).toContain('fam-1');
      });

      it('answers refresh with 409 (not 401 or 503), changes no row and starts no purge', async () => {
        jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1', id: 'rt-1' });
        failLock(lockTimeout());

        const error = await service.refreshTokens(signRefresh()).catch((err) => err);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error).not.toBeInstanceOf(UnauthorizedException);
        expect(error).not.toBeInstanceOf(ServiceUnavailableException);
        expect(error.getStatus()).toBe(409);
        expect(error.message).toBe('Refresh already in progress, retry');
        expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
        expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
        expect(service['purgeInFlight']).toBeNull();
      });

      it('passes any other lock error through unchanged', async () => {
        prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1' });
        const other = new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `40P01`.', {
          code: 'P2010',
          clientVersion: 'test',
          meta: { code: '40P01' },
        });
        failLock(other);

        await expect(service.logout('tok')).rejects.toBe(other);
      });
    });

    it('succeeds without locking or deleting anything when the token is unknown (no existence oracle)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.logout('whatever')).resolves.toEqual({ message: 'Logout successful' });

      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it.each([0, 2])('succeeds when the family delete removed %i rows', async (count) => {
      prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1' });
      prisma.refreshToken.deleteMany.mockResolvedValue({ count });

      await expect(service.logout('whatever')).resolves.toEqual({ message: 'Logout successful' });
    });
  });

  // These specs run against a small in-memory table instead of canned mock
  // answers, so they can assert what is left in the table and in what order
  // the service touched it. The fake transaction restores the rows when the
  // callback throws, like a real rollback: a revocation that is only thrown
  // away with the transaction shows up as rows that are still there. It does
  // not model row locks or isolation, so the advisory lock is pinned through
  // call order and through hooks that change the table while the lock is
  // "waiting", which is what a concurrent transaction does.
  describe('refresh token families (in-memory table)', () => {
    interface Row {
      id: string;
      userId: string;
      /** The SHA-256 hex of the token, as stored. */
      token: string;
      expiresAt: Date;
      createdAt: Date;
      familyId: string;
      rotatedAt: Date | null;
    }

    const matches = (row: Row, where: Record<string, unknown>) =>
      Object.entries(where).every(([key, cond]) => {
        const value = (row as unknown as Record<string, unknown>)[key];
        if (cond === null) return value === null || value === undefined;
        if (typeof cond !== 'object') return value === cond;
        const { lt } = cond as { lt?: Date };
        if (lt) return (value as Date) < lt;
        throw new Error(`unsupported condition on ${key}`);
      });

    const future = () => new Date(Date.now() + 60_000);
    const past = () => new Date(Date.now() - 60_000);
    // Expired long enough ago for the purge, which keeps a one minute margin.
    const longPast = () => new Date(Date.now() - 120_000);
    // The raw tokens by row id: the table only ever holds their hashes.
    let rawTokens: Map<string, string>;
    const raw = (r: Row) => rawTokens.get(r.id) as string;
    // A row with a real signed token: `name` makes the token unique.
    const row = (name: string, familyId: string, over: Partial<Row> = {}): Row => {
      const token = signRefresh({ jti: name });
      rawTokens.set(name, token);
      return {
        id: name,
        userId: 'user-1',
        token: sha(token),
        expiresAt: future(),
        createdAt: new Date(),
        familyId,
        rotatedAt: null,
        ...over,
      };
    };

    let table: {
      rows: Row[];
      commits: number;
      /** Every call the service made, in order. */
      order: string[];
      /** Runs while the family lock is being taken, like a concurrent transaction committing. */
      onLock: null | (() => void);
      failPurge: boolean;
      commitsAtPurge: number[];
    };

    const install = (initial: Row[]) => {
      table = {
        rows: initial.map((r) => ({ ...r })),
        commits: 0,
        order: [],
        onLock: null,
        failPurge: false,
        commitsAtPurge: [],
      };
      let seq = 0;
      const rt = prisma.refreshToken;
      rt.findUnique.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        table.order.push('id' in where ? 'find:id' : 'find:token');
        const found = table.rows.find((r) => matches(r, where));
        return found ? { ...found, user: { id: found.userId, email: 'user@example.com' } } : null;
      });
      rt.create.mockImplementation(async ({ data }: { data: Partial<Row> }) => {
        table.order.push('create');
        seq += 1;
        // A missing familyId takes the database default: its own new family.
        const created = {
          id: `new-${seq}`,
          createdAt: new Date(),
          rotatedAt: null,
          ...data,
          familyId: data.familyId ?? `default-family-${seq}`,
        } as Row;
        table.rows.push(created);
        return created;
      });
      rt.updateMany.mockImplementation(
        async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
          table.order.push('update');
          const hit = table.rows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        },
      );
      rt.deleteMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        table.order.push(`delete:${Object.keys(where).join('+')}`);
        const before = table.rows.length;
        table.rows = table.rows.filter((r) => !matches(r, where));
        return { count: before - table.rows.length };
      });
      prisma.$executeRaw.mockImplementation(async (strings: string[], ...values: unknown[]) => {
        const sql = strings.join('?');
        // Session settings for the transaction: no table effect.
        if (sql.includes('SET LOCAL')) return 0;
        if (sql.includes('pg_advisory_xact_lock')) {
          table.order.push(`lock:${String(values[0])}`);
          table.onLock?.();
          return 0;
        }
        if (sql.includes('DELETE FROM "refresh_tokens"')) {
          table.order.push('purge');
          table.commitsAtPurge.push(table.commits);
          if (table.failPurge) throw new Error('purge statement failed');
          const before = table.rows.length;
          // Like the real statement: only rows expired more than a minute ago.
          const cutoff = new Date(Date.now() - 60_000);
          table.rows = table.rows.filter((r) => !(r.expiresAt < cutoff));
          return before - table.rows.length;
        }
        throw new Error(`unexpected raw SQL: ${sql}`);
      });
      prisma.$transaction.mockImplementation(async (fn: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]) => {
        // A statement batch (the purge) is not an interactive transaction and
        // is not counted as a commit of a refresh or logout.
        if (Array.isArray(fn)) return Promise.all(fn);
        const snapshot = table.rows.map((r) => ({ ...r }));
        try {
          const result = await fn(prisma);
          table.commits += 1;
          return result;
        } catch (err) {
          table.rows = snapshot;
          throw err;
        }
      });
    };

    beforeEach(() => {
      rawTokens = new Map();
    });

    const idsLeft = () => table.rows.map((r) => r.id).sort();
    const firstMutation = () => table.order.findIndex((s) => /^(update|delete|create)/.test(s));

    it('revokes the whole family when a rotated token is presented again, and the revocation commits', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      const successor = row('successor', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([rotated, successor, otherFamily]);

      await expect(
        service.refreshTokens(raw(rotated), { ip: '198.51.100.7', userAgent: 'demo-agent/2.0' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      // Both the presented token and its successor are gone. They are gone
      // AFTER the 401: the transaction resolved (committed) and the throw came
      // later, so nothing was rolled back.
      expect(table.commits).toBe(1);
      expect(idsLeft()).toEqual(['other-device']);
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { familyId: 'fam-1' },
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('user-1');
      expect(message).toContain('fam-1');
      expect(message).toContain('198.51.100.7');
      expect(message).toContain('demo-agent/2.0');
      expect(message).not.toContain(raw(rotated));
      expect(message).not.toContain(rotated.token);
    });

    it('takes the family lock before it changes anything, and reads the row again after the lock', async () => {
      const live = row('live', 'fam-1');
      install([live]);

      await service.refreshTokens(raw(live));

      // lookup by token, lock, read again by id, then the writes.
      expect(table.order.slice(0, 3)).toEqual(['find:token', 'lock:fam-1', 'find:id']);
      expect(table.order.indexOf('lock:fam-1')).toBeLessThan(firstMutation());
      expect(table.order.slice(3)).toEqual(['update', 'create', 'purge']);
    });

    it('takes the family lock before the family delete on the reuse path too', async () => {
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      install([rotated]);

      await expect(service.refreshTokens(raw(rotated))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(table.order).toEqual(['find:token', 'lock:fam-1', 'find:id', 'delete:familyId']);
    });

    it('a concurrent rotation that commits while this request waits for the lock is reuse, and its successor is revoked too', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const contested = row('contested', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([contested, otherFamily]);
      // While this request waits, the other request rotates the same token
      // and inserts its successor. Only the re-read after the lock sees that.
      table.onLock = () => {
        table.onLock = null;
        const old = table.rows.find((r) => r.id === 'contested') as Row;
        old.rotatedAt = new Date();
        table.rows.push(row('winners-successor', 'fam-1'));
      };

      await expect(service.refreshTokens(raw(contested))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      // The family delete saw the successor: the thief keeps nothing.
      expect(idsLeft()).toEqual(['other-device']);
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('reuse');
    });

    it('a row that a concurrent logout removed while this request waited is not found, and nothing is deleted or issued', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const gone = row('gone', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([gone, otherFamily]);
      table.onLock = () => {
        table.rows = table.rows.filter((r) => r.familyId !== 'fam-1');
      };

      await expect(service.refreshTokens(raw(gone))).rejects.toBeInstanceOf(UnauthorizedException);

      expect(idsLeft()).toEqual(['other-device']);
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(String(warn.mock.calls[0][0])).toContain('not found');
    });

    it('stops the thief and the owner alike: after reuse the newest token is dead too', async () => {
      const original = row('original', 'fam-1');
      install([original]);

      const first = await service.refreshTokens(raw(original));
      expect(table.rows.map((r) => r.familyId)).toEqual(['fam-1', 'fam-1']);

      // Presenting the original again is reuse.
      await expect(service.refreshTokens(raw(original))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(table.rows).toHaveLength(0);

      // The token the first refresh handed out no longer works.
      await expect(service.refreshTokens(first.refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('treats a lost conditional update as reuse (defence in depth under the lock) and revokes the family', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const contested = row('contested', 'fam-1');
      const winnersToken = row('winners-token', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([contested, winnersToken, otherFamily]);
      prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.refreshTokens(raw(contested))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(table.commits).toBe(1);
      expect(idsLeft()).toEqual(['other-device']);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('fam-1');
    });

    it('rotation marks the old row and keeps it, and the new row joins the same family', async () => {
      const legacy = row('legacy', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([legacy, otherFamily]);

      const result = await service.refreshTokens(raw(legacy));

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'legacy', rotatedAt: null },
        data: { rotatedAt: expect.any(Date) },
      });
      const old = table.rows.find((r) => r.id === 'legacy');
      expect(old?.rotatedAt).toBeInstanceOf(Date);

      const issued = table.rows.find((r) => r.token === sha(result.refreshToken));
      expect(issued).toBeDefined();
      expect(issued?.familyId).toBe('fam-1');
      expect(issued?.rotatedAt).toBeNull();

      // The user's other family is untouched.
      expect(table.rows.find((r) => r.id === 'other-device')).toMatchObject({
        familyId: 'fam-2',
        rotatedAt: null,
      });
    });

    it('the table never holds a raw token: only SHA-256 hashes, and lookups go by hash', async () => {
      const hashed = await bcrypt.hash('pw', 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      install([]);

      const login = await service.login({ email: 'user@example.com', password: 'pw' });
      const refreshed = await service.refreshTokens(login.refreshToken);
      await service.logout(refreshed.refreshToken);

      // Rows existed after the login and the refresh; check what was written.
      const written = prisma.refreshToken.create.mock.calls.map(([arg]) => arg.data.token);
      expect(written).toEqual([sha(login.refreshToken), sha(refreshed.refreshToken)]);
      written.forEach((token) => expect(token).toMatch(/^[0-9a-f]{64}$/));
      const lookups = prisma.refreshToken.findUnique.mock.calls
        .map(([arg]) => arg.where)
        .filter((where) => 'token' in where)
        .map((where) => where.token);
      expect(lookups).toEqual([
        sha(login.refreshToken),
        sha(refreshed.refreshToken),
      ]);
      const everything = JSON.stringify([
        prisma.refreshToken.create.mock.calls,
        prisma.refreshToken.findUnique.mock.calls,
        prisma.refreshToken.updateMany.mock.calls,
        prisma.refreshToken.deleteMany.mock.calls,
        prisma.$executeRaw.mock.calls,
      ]);
      expect(everything).not.toContain(login.refreshToken);
      expect(everything).not.toContain(refreshed.refreshToken);
    });

    it('a plaintext row that existed before hashing no longer matches: that token gets 401 and is not rotated', async () => {
      const plaintext = signRefresh({ jti: 'plain' });
      // The old format stored the token string itself.
      install([{ ...row('legacy-plain', 'fam-1'), token: plaintext }]);

      await expect(service.refreshTokens(plaintext)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('a rotated-away token that is presented later changes nothing for other families', async () => {
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      const otherFamily = row('other-device', 'fam-2');
      const otherUser = row('someone-else', 'fam-3', { userId: 'user-2' });
      install([rotated, otherFamily, otherUser]);

      await expect(service.refreshTokens(raw(rotated))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(idsLeft()).toEqual(['other-device', 'someone-else']);
    });

    it('answers a token with no row with 401, takes no lock and deletes no family', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const other = row('other-device', 'fam-2');
      install([other]);

      await expect(service.refreshTokens(signRefresh({ jti: 'ghost' }))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(idsLeft()).toEqual(['other-device']);
      expect(table.order).toEqual(['find:token']);
      expect(String(warn.mock.calls[0][0])).toContain('not found');
    });

    it('defensive branch: an expired row that was never rotated answers 401 and is left unmarked for the purge', async () => {
      const stale = row('stale', 'fam-1', { expiresAt: past() });
      install([stale]);

      await expect(service.refreshTokens(raw(stale))).rejects.toThrow('Invalid refresh token');

      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(table.rows[0].rotatedAt).toBeNull();
    });

    it('an expired row that is also rotated is reuse, not an expiry', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const staleRotated = row('stale-rotated', 'fam-1', {
        expiresAt: past(),
        rotatedAt: new Date(Date.now() - 120_000),
      });
      const sibling = row('sibling', 'fam-1');
      install([staleRotated, sibling]);

      await expect(service.refreshTokens(raw(staleRotated))).rejects.toThrow(
        'Invalid refresh token',
      );

      expect(table.rows).toHaveLength(0);
      expect(String(warn.mock.calls[0][0])).toContain('reuse');
    });

    it("login purges every user's expired rows, after the token is written", async () => {
      const hashed = await bcrypt.hash('pw', 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      const expiredOther = row('expired-other-user', 'fam-9', { userId: 'user-2', expiresAt: longPast() });
      const justExpired = row('just-expired', 'fam-7', { userId: 'user-4', expiresAt: new Date(Date.now() - 30_000) });
      const liveOther = row('live-other-user', 'fam-8', { userId: 'user-3' });
      install([expiredOther, justExpired, liveOther]);

      await service.login({ email: 'user@example.com', password: 'pw' });
      await purgeDone();

      expect(idsLeft()).toContain('live-other-user');
      // Inside the one minute margin: kept.
      expect(idsLeft()).toContain('just-expired');
      expect(idsLeft()).not.toContain('expired-other-user');
      expect(table.order).toEqual(['create', 'purge']);
      // Login has no interactive transaction, and the purge is not part of one.
      expect(interactiveTransactions()).toHaveLength(0);
    });

    it('a refresh purges every expired row after its transaction committed', async () => {
      const live = row('live', 'fam-1');
      const expiredOther = row('expired-other-user', 'fam-9', { userId: 'user-2', expiresAt: longPast() });
      install([live, expiredOther]);

      await service.refreshTokens(raw(live));
      await purgeDone();

      expect(idsLeft()).not.toContain('expired-other-user');
      expect(table.commitsAtPurge).toEqual([1]);
    });

    it('a purge that fails does not fail the refresh, and the rotation stays committed', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const live = row('live', 'fam-1');
      install([live]);
      table.failPurge = true;

      const result = await service.refreshTokens(raw(live));
      await purgeDone();

      expect(result.message).toBe('Token refreshed successfully');
      expect(table.commits).toBe(1);
      expect(table.rows).toHaveLength(2);
      expect(String(warn.mock.calls[0][0])).toContain('purge failed');
    });

    it('logout with a live token deletes its whole family under the lock and leaves other families', async () => {
      const live = row('live', 'fam-1');
      const earlier = row('earlier', 'fam-1', { rotatedAt: new Date() });
      const otherFamily = row('other-device', 'fam-2');
      install([live, earlier, otherFamily]);

      await expect(service.logout(raw(live))).resolves.toEqual({ message: 'Logout successful' });

      expect(idsLeft()).toEqual(['other-device']);
      expect(table.order).toEqual(['find:token', 'lock:fam-1', 'delete:familyId']);
      expect(table.commits).toBe(1);
    });

    it('logout with an already rotated token also deletes its family', async () => {
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      const successor = row('successor', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([rotated, successor, otherFamily]);

      await service.logout(raw(rotated));

      expect(idsLeft()).toEqual(['other-device']);
    });

    it('logout waits for a rotation in flight, so the successor it inserted is deleted too', async () => {
      const live = row('live', 'fam-1');
      install([live]);
      // The rotation commits (rotates the row and inserts a successor) while
      // logout waits for the lock. Logout's family delete runs after the lock,
      // so it sees the successor.
      table.onLock = () => {
        table.onLock = null;
        const old = table.rows.find((r) => r.id === 'live') as Row;
        old.rotatedAt = new Date();
        table.rows.push(row('successor', 'fam-1'));
      };

      await service.logout(raw(live));

      expect(table.rows).toHaveLength(0);
    });

    it('logout with an unknown token succeeds, takes no lock and deletes nothing', async () => {
      const other = row('other-device', 'fam-2');
      install([other]);

      await expect(service.logout('no-such-token')).resolves.toEqual({
        message: 'Logout successful',
      });

      expect(idsLeft()).toEqual(['other-device']);
      expect(table.order).toEqual(['find:token']);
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
