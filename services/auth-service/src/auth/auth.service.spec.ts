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
      updateMany: jest.Mock;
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
        updateMany: jest.fn(),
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

    it('purges all expired refresh rows on a successful login', async () => {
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
      // Every user's expired rows, not only the one logging in.
      expect(where).not.toHaveProperty('userId');
      expect(where.expiresAt.lt).toBeInstanceOf(Date);
      expect(where.expiresAt.lt.getTime()).toBeLessThanOrEqual(Date.now());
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
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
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
    });

    it('purges all expired rows as part of a successful rotation', async () => {
      const oldToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(rowFor(oldToken));
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 0 });
      prisma.refreshToken.create.mockResolvedValue({});

      await service.refreshTokens(oldToken);

      const purge = prisma.refreshToken.deleteMany.mock.calls
        .map(([arg]) => arg.where)
        .find((where) => where.expiresAt);
      expect(purge).not.toHaveProperty('userId');
      expect(purge.expiresAt.lt).toBeInstanceOf(Date);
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

    it('answers a genuine refresh token with no row with 401, logs a warning and revokes nothing', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.refreshToken.findUnique.mockResolvedValue(null);
      const token = signRefresh();

      await expect(service.refreshTokens(token)).rejects.toBeInstanceOf(UnauthorizedException);

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toBe(
        'Refresh token not found for user user-1 (logged out, revoked or purged)',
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

    it('marks and rejects a refresh token whose stored expiry has passed, issuing nothing', async () => {
      const expiredToken = signRefresh();
      prisma.refreshToken.findUnique.mockResolvedValue(
        rowFor(expiredToken, { id: 'rt-expired', expiresAt: new Date(Date.now() - 60_000) }),
      );
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.refreshTokens(expiredToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'rt-expired', rotatedAt: null },
        data: { rotatedAt: expect.any(Date) },
      });
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('deletes the family of a known refresh token', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1' });
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 2 });

      const result = await service.logout('tok');

      expect(result.message).toBe('Logout successful');
      expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith({
        where: { token: 'tok' },
        select: { familyId: true },
      });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { familyId: 'fam-1' },
      });
      expect(prisma.refreshToken.delete).not.toHaveBeenCalled();
    });

    it('succeeds without deleting anything when the token is unknown (no existence oracle)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.logout('whatever')).resolves.toEqual({ message: 'Logout successful' });

      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    });

    it.each([0, 2])('succeeds when the family delete removed %i rows', async (count) => {
      prisma.refreshToken.findUnique.mockResolvedValue({ familyId: 'fam-1' });
      prisma.refreshToken.deleteMany.mockResolvedValue({ count });

      await expect(service.logout('whatever')).resolves.toEqual({ message: 'Logout successful' });
    });
  });

  // These specs run against a small in-memory table instead of canned mock
  // answers, so they can assert what is left in the table. The fake
  // transaction restores the rows when the callback throws, like a real
  // rollback: a revocation that is only thrown away with the transaction
  // shows up as rows that are still there.
  describe('refresh token families (in-memory table)', () => {
    interface Row {
      id: string;
      userId: string;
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
    // A row with a real signed token: `name` makes the token unique.
    const row = (name: string, familyId: string, over: Partial<Row> = {}): Row => ({
      id: name,
      userId: 'user-1',
      token: signRefresh({ jti: name }),
      expiresAt: future(),
      createdAt: new Date(),
      familyId,
      rotatedAt: null,
      ...over,
    });

    let table: { rows: Row[]; commits: number };

    const install = (initial: Row[]) => {
      table = { rows: initial.map((r) => ({ ...r })), commits: 0 };
      let seq = 0;
      const rt = prisma.refreshToken;
      rt.findUnique.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        const found = table.rows.find((r) => matches(r, where));
        return found ? { ...found, user: { id: found.userId, email: 'user@example.com' } } : null;
      });
      rt.create.mockImplementation(async ({ data }: { data: Partial<Row> }) => {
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
          const hit = table.rows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        },
      );
      rt.deleteMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        const before = table.rows.length;
        table.rows = table.rows.filter((r) => !matches(r, where));
        return { count: before - table.rows.length };
      });
      prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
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

    const idsLeft = () => table.rows.map((r) => r.id).sort();

    it('revokes the whole family when a rotated token is presented again, and the revocation commits', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      const successor = row('successor', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([rotated, successor, otherFamily]);

      await expect(service.refreshTokens(rotated.token)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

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
      expect(message).not.toContain(rotated.token);
    });

    it('stops the thief and the owner alike: after reuse the newest token is dead too', async () => {
      const original = row('original', 'fam-1');
      install([original]);

      const first = await service.refreshTokens(original.token);
      expect(table.rows.map((r) => r.familyId)).toEqual(['fam-1', 'fam-1']);

      // Presenting the original again is reuse.
      await expect(service.refreshTokens(original.token)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(table.rows).toHaveLength(0);

      // The token the first refresh handed out no longer works.
      await expect(service.refreshTokens(first.refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('treats the loser of a concurrent refresh as reuse and revokes the family', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const contested = row('contested', 'fam-1');
      const winnersToken = row('winners-token', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([contested, winnersToken, otherFamily]);
      // The winner marked the row after this request read it: the conditional
      // update finds no row with rotatedAt null.
      prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.refreshTokens(contested.token)).rejects.toBeInstanceOf(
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

      const result = await service.refreshTokens(legacy.token);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'legacy', rotatedAt: null },
        data: { rotatedAt: expect.any(Date) },
      });
      const old = table.rows.find((r) => r.id === 'legacy');
      expect(old?.rotatedAt).toBeInstanceOf(Date);

      const issued = table.rows.find((r) => r.token === result.refreshToken);
      expect(issued).toBeDefined();
      expect(issued?.familyId).toBe('fam-1');
      expect(issued?.rotatedAt).toBeNull();

      // The user's other family is untouched.
      expect(table.rows.find((r) => r.id === 'other-device')).toMatchObject({
        familyId: 'fam-2',
        rotatedAt: null,
      });
    });

    it('a rotated-away token that is presented later changes nothing for other families', async () => {
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      const otherFamily = row('other-device', 'fam-2');
      const otherUser = row('someone-else', 'fam-3', { userId: 'user-2' });
      install([rotated, otherFamily, otherUser]);

      await expect(service.refreshTokens(rotated.token)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(idsLeft()).toEqual(['other-device', 'someone-else']);
    });

    it('answers a token with no row with 401 and deletes no family', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const other = row('other-device', 'fam-2');
      install([other]);

      await expect(service.refreshTokens(signRefresh({ jti: 'ghost' }))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(idsLeft()).toEqual(['other-device']);
      expect(String(warn.mock.calls[0][0])).toContain('not found');
    });

    it('rotating a token whose stored expiry has passed answers 401 and issues nothing', async () => {
      const stale = row('stale', 'fam-1', { expiresAt: past() });
      install([stale]);

      await expect(service.refreshTokens(stale.token)).rejects.toThrow('Refresh token expired');

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('login purges every expired row, not only the logging-in user\'s', async () => {
      const hashed = await bcrypt.hash('pw', 4);
      prisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@example.com',
        password: hashed,
      });
      const expiredOther = row('expired-other-user', 'fam-9', { userId: 'user-2', expiresAt: past() });
      const liveOther = row('live-other-user', 'fam-8', { userId: 'user-3' });
      install([expiredOther, liveOther]);

      await service.login({ email: 'user@example.com', password: 'pw' });

      expect(idsLeft()).toContain('live-other-user');
      expect(idsLeft()).not.toContain('expired-other-user');
      const purge = prisma.refreshToken.deleteMany.mock.calls
        .map(([arg]) => arg.where)
        .find((where) => where.expiresAt);
      expect(purge).not.toHaveProperty('userId');
    });

    it('a refresh purges every expired row too', async () => {
      const live = row('live', 'fam-1');
      const expiredOther = row('expired-other-user', 'fam-9', { userId: 'user-2', expiresAt: past() });
      install([live, expiredOther]);

      await service.refreshTokens(live.token);

      expect(idsLeft()).not.toContain('expired-other-user');
    });

    it('logout with a live token deletes its whole family and leaves other families', async () => {
      const live = row('live', 'fam-1');
      const earlier = row('earlier', 'fam-1', { rotatedAt: new Date() });
      const otherFamily = row('other-device', 'fam-2');
      install([live, earlier, otherFamily]);

      await expect(service.logout(live.token)).resolves.toEqual({ message: 'Logout successful' });

      expect(idsLeft()).toEqual(['other-device']);
    });

    it('logout with an already rotated token also deletes its family', async () => {
      const rotated = row('rotated', 'fam-1', { rotatedAt: new Date() });
      const successor = row('successor', 'fam-1');
      const otherFamily = row('other-device', 'fam-2');
      install([rotated, successor, otherFamily]);

      await service.logout(rotated.token);

      expect(idsLeft()).toEqual(['other-device']);
    });

    it('logout with an unknown token succeeds and deletes nothing', async () => {
      const other = row('other-device', 'fam-2');
      install([other]);

      await expect(service.logout('no-such-token')).resolves.toEqual({
        message: 'Logout successful',
      });

      expect(idsLeft()).toEqual(['other-device']);
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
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
