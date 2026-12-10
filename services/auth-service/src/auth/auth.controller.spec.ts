import { createHash } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { Global, INestApplication, Logger, Module, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuthModule } from './auth.module';
import { AuthService } from './auth.service';
import { getJwtSecret } from './jwt-secret';

/**
 * Drives the real AuthModule (controller, service, JwtModule and passport
 * strategy as registered in production) over HTTP, with only the database
 * replaced by an in-memory fake. (supertest is not a dependency of this
 * package, so node:http is used.)
 */
interface UserRow {
  id: string;
  email: string;
  password: string;
}
interface RefreshRow {
  id: string;
  token: string;
  userId: string;
  expiresAt: Date;
  /** A row without one (pushed by a test) is its own family, like the column default. */
  familyId?: string;
  rotatedAt?: Date | null;
}

/** The SHA-256 hex the service stores in place of the token. */
const sha = (token: string) => createHash('sha256').update(token).digest('hex');

/** Lets other in-flight requests run, so two concurrent calls really interleave. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function createFakePrisma() {
  /** When set, taking a family advisory lock fails with this error. */
  let lockFailure: Error | null = null;
  const users: UserRow[] = [];
  const refreshTokens: RefreshRow[] = [];
  let seq = 0;
  const fake = {
    users,
    refreshTokens,
    /** Test hook run at the start of every refresh token lookup. */
    beforeFind: null as null | (() => Promise<void>),
    // No isolation, no rollback and no locks. This fake pins the HTTP shape
    // only (status codes, bodies, what is left in the table). The isolation
    // behaviour (advisory lock, call order, rollback) is pinned by the
    // in-memory table in auth.service.spec.ts, not here.
    // The purge runs its statements as a batch (an array); a callback is a
    // refresh or logout transaction.
    $transaction: async <T>(fn: ((tx: any) => Promise<T>) | Promise<unknown>[]) =>
      Array.isArray(fn) ? Promise.all(fn) : fn(fake),
    // The lock settings and the advisory lock are no-ops here; the purge deletes rows that expired
    // more than a minute ago, like the real statement.
    setLockFailure: (error: Error | null) => {
      lockFailure = error;
    },
    $executeRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (lockFailure && sql.includes('pg_advisory_xact_lock')) throw lockFailure;
      if (!sql.includes('DELETE FROM "refresh_tokens"')) return 0;
      await tick();
      let count = 0;
      const cutoff = new Date(Date.now() - 60_000);
      for (let i = refreshTokens.length - 1; i >= 0; i--) {
        if (refreshTokens[i].expiresAt < cutoff) {
          refreshTokens.splice(i, 1);
          count++;
        }
      }
      return count;
    },
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
        users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null,
      create: async ({ data }: { data: { email: string; password: string } }) => {
        const row = { id: `user-${++seq}`, ...data };
        users.push(row);
        return { ...row, createdAt: new Date() };
      },
    },
    refreshToken: {
      findUnique: async ({ where }: { where: { token?: string; id?: string } }) => {
        await fake.beforeFind?.();
        await tick();
        const row = refreshTokens.find((r) =>
          where.id !== undefined ? r.id === where.id : r.token === where.token,
        );
        if (!row) return null;
        return { ...row, user: users.find((u) => u.id === row.userId) };
      },
      create: async ({ data }: { data: Omit<RefreshRow, 'id'> }) => {
        // Like the real column, token is unique.
        if (refreshTokens.some((r) => r.token === data.token)) {
          throw new Error('Unique constraint failed on the fields: (`token`)');
        }
        const id = `rt-${++seq}`;
        // A missing familyId takes the column default: a family of its own.
        const row = { rotatedAt: null, ...data, id, familyId: data.familyId ?? `fam-${id}` };
        refreshTokens.push(row);
        return row;
      },
      // The conditional update rotation relies on. Like one SQL statement,
      // matching and writing happen with no gap in between.
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; rotatedAt: null };
        data: { rotatedAt: Date };
      }) => {
        await tick();
        const hit = refreshTokens.filter(
          (r) => r.id === where.id && (r.rotatedAt ?? null) === where.rotatedAt,
        );
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
      // Like Prisma, deleting a row that is already gone throws P2025.
      delete: async ({ where }: { where: { id: string } }) => {
        await tick();
        const i = refreshTokens.findIndex((r) => r.id === where.id);
        if (i < 0) {
          throw Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' });
        }
        refreshTokens.splice(i, 1);
      },
      deleteMany: async ({
        where,
      }: {
        where: {
          id?: string;
          token?: string;
          userId?: string;
          familyId?: string;
          expiresAt?: { lt: Date };
        };
      }) => {
        await tick();
        let count = 0;
        for (let i = refreshTokens.length - 1; i >= 0; i--) {
          const r = refreshTokens[i];
          if (
            (where.id === undefined || r.id === where.id) &&
            (where.token === undefined || r.token === where.token) &&
            (where.userId === undefined || r.userId === where.userId) &&
            (where.familyId === undefined || (r.familyId ?? r.id) === where.familyId) &&
            (where.expiresAt === undefined || r.expiresAt < where.expiresAt.lt)
          ) {
            refreshTokens.splice(i, 1);
            count++;
          }
        }
        return { count };
      },
    },
  };
  return fake;
}

describe('Auth endpoints over HTTP', () => {
  let app: INestApplication;
  let port: number;
  let prisma: ReturnType<typeof createFakePrisma>;
  let authService: AuthService;

  /** The purge runs in the background after a login or refresh: wait for it. */
  const purgeDone = async () => {
    await authService['purgeInFlight'];
  };

  beforeAll(async () => {
    prisma = createFakePrisma();

    @Global()
    @Module({
      providers: [{ provide: PrismaService, useValue: prisma }],
      exports: [PrismaService],
    })
    class FakePrismaModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [FakePrismaModule, AuthModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
    authService = app.get(AuthService);
  });

  // Spies on Logger.prototype must never outlive the test that made them, even
  // when an assertion fails halfway, or the failure cascades into later tests.
  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  function call(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
      const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const headers: Record<string, string | number> = { ...opts.headers };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (data !== undefined) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(data);
      }
      const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let out = '';
        res.on('data', (chunk) => (out += chunk));
        res.on('end', () => {
          let json: any;
          try {
            json = JSON.parse(out);
          } catch {
            json = out;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  }

  async function registerAndLogin(email: string) {
    const credentials = { email, password: 'correct-horse-battery' };
    expect((await call('POST', '/auth/register', { body: credentials })).status).toBe(201);
    const login = await call('POST', '/auth/login', { body: credentials });
    expect(login.status).toBe(200);
    return login.json as { accessToken: string; refreshToken: string; user: { id: string } };
  }

  it('lets a freshly issued access token reach a protected route', async () => {
    const { accessToken } = await registerAndLogin('flow@example.com');

    const me = await call('GET', '/auth/me', { token: accessToken });

    expect(me.status).toBe(200);
    expect(me.json.email).toBe('flow@example.com');
  });

  it('rejects a token signed with HS512 even when the secret is right', async () => {
    const { user } = await registerAndLogin('hs512@example.com');
    const forged = new JwtService({ secret: getJwtSecret() }).sign(
      { sub: user.id, email: 'hs512@example.com' },
      { algorithm: 'HS512', expiresIn: '5m', issuer: 'auth-service' },
    );

    const me = await call('GET', '/auth/me', { token: forged });

    expect(me.status).toBe(401);
  });

  it('rejects a refresh token used as a bearer access token', async () => {
    const { refreshToken } = await registerAndLogin('bearer-refresh@example.com');

    const me = await call('GET', '/auth/me', { token: refreshToken });

    expect(me.status).toBe(401);
  });

  it('rejects a service token on a user route', async () => {
    const { user } = await registerAndLogin('service-on-user@example.com');
    const serviceToken = new JwtService({ secret: getJwtSecret() }).sign(
      { sub: user.id, typ: 'service', aud: 'notification-service' },
      { expiresIn: '1m', issuer: 'auth-service' },
    );

    const me = await call('GET', '/auth/me', { token: serviceToken });

    expect(me.status).toBe(401);
  });

  it('rejects an access token sent to /auth/refresh', async () => {
    const { accessToken } = await registerAndLogin('access-on-refresh@example.com');

    const res = await call('POST', '/auth/refresh', { body: { refreshToken: accessToken } });

    expect(res.status).toBe(401);
  });

  it('still refreshes end to end: a new pair is issued and the new access token works', async () => {
    const { refreshToken } = await registerAndLogin('refresh-flow@example.com');

    const refreshed = await call('POST', '/auth/refresh', { body: { refreshToken } });

    expect(refreshed.status).toBe(200);
    expect(refreshed.json.message).toBe('Token refreshed successfully');
    const me = await call('GET', '/auth/me', { token: refreshed.json.accessToken });
    expect(me.status).toBe(200);
    expect(me.json.email).toBe('refresh-flow@example.com');
    // The new refresh token is itself a refresh token, not a bearer token.
    expect((await call('GET', '/auth/me', { token: refreshed.json.refreshToken })).status).toBe(401);
    expect(
      (await call('POST', '/auth/refresh', { body: { refreshToken: refreshed.json.refreshToken } }))
        .status,
    ).toBe(200);
  });

  // The fake has no locks and no isolation, so this checks the HTTP outcome of
  // two concurrent refreshes (200 then 401, no rows left), not database
  // isolation. The advisory lock is pinned in auth.service.spec.ts and run
  // against a real Postgres in auth.service.pg.spec.ts.
  it('HTTP outcome of two concurrent refreshes of one token: one 200, one 401 (not 500), and no rows left for the user', async () => {
    const { refreshToken, user } = await registerAndLogin('race@example.com');
    // Hold both lookups until both requests have arrived, so both read the
    // row before either consumes it. Without this the second request can
    // arrive after the first finished, which is replay, not a race.
    let arrived = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>((resolve) => (release = resolve));
    prisma.beforeFind = async () => {
      if (++arrived === 2) release();
      await bothArrived;
    };

    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    let a: { status: number; json: any };
    let b: { status: number; json: any };
    try {
      [a, b] = await Promise.all([
        call('POST', '/auth/refresh', { body: { refreshToken } }),
        call('POST', '/auth/refresh', { body: { refreshToken } }),
      ]);
    } finally {
      prisma.beforeFind = null;
    }

    expect([a.status, b.status].sort()).toEqual([200, 401]);
    // The loser is reuse, not a missing token: one warning, naming the family.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`Refresh token reuse for user ${user.id}`);
    // The loser revoked the family, so the winner's new refresh token is gone
    // too (strict reading of the BCP: no grace window).
    const winner = a.status === 200 ? a : b;
    expect(prisma.refreshTokens.filter((r) => r.userId === user.id)).toHaveLength(0);
    expect(
      (await call('POST', '/auth/refresh', { body: { refreshToken: winner.json.refreshToken } }))
        .status,
    ).toBe(401);
    // The winner's access token is not revoked: it lives until it expires.
    expect((await call('GET', '/auth/me', { token: winner.json.accessToken })).status).toBe(200);
  });

  it('answers a replayed, already rotated refresh token with 401, revokes its family and keeps the other sessions', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { refreshToken: first, user } = await registerAndLogin('reuse@example.com');
    const rotated = await call('POST', '/auth/refresh', { body: { refreshToken: first } });
    expect(rotated.status).toBe(200);
    // A second session of the same user is a family of its own and must
    // survive the replay.
    const other = await call('POST', '/auth/login', {
      body: { email: 'reuse@example.com', password: 'correct-horse-battery' },
    });
    // The rotated row stays (marked), plus its successor, plus the second login.
    expect(prisma.refreshTokens.filter((r) => r.userId === user.id)).toHaveLength(3);
    const familyId = prisma.refreshTokens.find((r) => r.token === sha(first))?.familyId;
    expect(familyId).toBeDefined();
    expect(prisma.refreshTokens.find((r) => r.token === sha(rotated.json.refreshToken))?.familyId).toBe(
      familyId,
    );
    expect(prisma.refreshTokens.find((r) => r.token === sha(other.json.refreshToken))?.familyId).not.toBe(
      familyId,
    );

    const replay = await call('POST', '/auth/refresh', { body: { refreshToken: first } });

    expect(replay.status).toBe(401);
    // The replayed token and its successor are gone, the other session is not.
    expect(prisma.refreshTokens.filter((r) => r.userId === user.id).map((r) => r.token)).toEqual([
      sha(other.json.refreshToken),
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`Refresh token reuse for user ${user.id}`);
    expect(String(warn.mock.calls[0][0])).toContain(String(familyId));
    expect(String(warn.mock.calls[0][0])).not.toContain(first);
    expect(
      (await call('POST', '/auth/refresh', { body: { refreshToken: rotated.json.refreshToken } }))
        .status,
    ).toBe(401);
    expect(
      (await call('POST', '/auth/refresh', { body: { refreshToken: other.json.refreshToken } }))
        .status,
    ).toBe(200);
  });

  it('puts the client address and user agent of a replayed refresh request in the reuse warning, and never the token or its hash', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { refreshToken: first } = await registerAndLogin('context@example.com');
    await call('POST', '/auth/refresh', { body: { refreshToken: first } });

    const replay = await call('POST', '/auth/refresh', {
      body: { refreshToken: first },
      headers: { 'user-agent': 'demo-client/3.1' },
    });

    expect(replay.status).toBe(401);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('Refresh token reuse');
    // The request came from the loopback address; Express may report it as
    // an IPv4-mapped IPv6 address.
    expect(message).toMatch(/ip "(::ffff:)?127\.0\.0\.1",/);
    expect(message).toContain('demo-client/3.1');
    expect(message).not.toContain(first);
    expect(message).not.toContain(sha(first));
  });

  it('puts the client in the not-found warning of a refresh after logout', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { refreshToken } = await registerAndLogin('context-gone@example.com');
    await call('POST', '/auth/logout', { body: { refreshToken } });

    const res = await call('POST', '/auth/refresh', {
      body: { refreshToken },
      headers: { 'user-agent': 'demo-client/3.1' },
    });

    expect(res.status).toBe(401);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('Refresh token not found');
    expect(message).toContain('demo-client/3.1');
  });

  it('does not revoke other users when a token is replayed', async () => {
    const victim = await registerAndLogin('bystander@example.com');
    const { refreshToken } = await registerAndLogin('replayer@example.com');
    await call('POST', '/auth/refresh', { body: { refreshToken } });

    await call('POST', '/auth/refresh', { body: { refreshToken } });

    expect(prisma.refreshTokens.some((r) => r.userId === victim.user.id)).toBe(true);
  });

  describe('logout', () => {
    it('answers 200 on a second logout with the same token and keeps other sessions', async () => {
      const { refreshToken, user } = await registerAndLogin('double-logout@example.com');
      const other = await call('POST', '/auth/login', {
        body: { email: 'double-logout@example.com', password: 'correct-horse-battery' },
      });

      const first = await call('POST', '/auth/logout', { body: { refreshToken } });
      const second = await call('POST', '/auth/logout', { body: { refreshToken } });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.json).toEqual(first.json);
      expect(prisma.refreshTokens.filter((r) => r.userId === user.id).map((r) => r.token)).toEqual([
        sha(other.json.refreshToken),
      ]);
    });

    it('revokes the whole family when the token given is one that was already rotated', async () => {
      const { refreshToken: first, user } = await registerAndLogin('rotated-logout@example.com');
      const rotated = await call('POST', '/auth/refresh', { body: { refreshToken: first } });
      expect(rotated.status).toBe(200);

      const res = await call('POST', '/auth/logout', { body: { refreshToken: first } });

      expect(res.status).toBe(200);
      expect(prisma.refreshTokens.filter((r) => r.userId === user.id)).toHaveLength(0);
      expect(
        (await call('POST', '/auth/refresh', { body: { refreshToken: rotated.json.refreshToken } }))
          .status,
      ).toBe(401);
    });

    it('answers 200 for a token that was never issued, the same as for a real one', async () => {
      const res = await call('POST', '/auth/logout', { body: { refreshToken: 'never-issued' } });

      expect(res.status).toBe(200);
      expect(res.json).toEqual({ message: 'Logout successful' });
    });

    it('answers 200 to both of two concurrent logouts with the same token', async () => {
      const { refreshToken } = await registerAndLogin('race-logout@example.com');

      const [a, b] = await Promise.all([
        call('POST', '/auth/logout', { body: { refreshToken } }),
        call('POST', '/auth/logout', { body: { refreshToken } }),
      ]);

      expect([a.status, b.status]).toEqual([200, 200]);
    });
  });

  describe('token issuer and secret', () => {
    it('rejects a user token signed with SERVICE_JWT_SECRET', async () => {
      const { user } = await registerAndLogin('svc-secret@example.com');
      const forged = new JwtService({ secret: process.env.SERVICE_JWT_SECRET }).sign(
        { sub: user.id, email: 'svc-secret@example.com' },
        { expiresIn: '5m', issuer: 'auth-service' },
      );

      expect((await call('GET', '/auth/me', { token: forged })).status).toBe(401);
    });

    it.each([
      ['another issuer', { issuer: 'queue-worker' }],
      ['no issuer', {}],
    ])('rejects a user token with %s on a user route', async (_label, opts) => {
      const { user } = await registerAndLogin(`iss-${Math.random()}@example.com`);
      const forged = new JwtService({ secret: getJwtSecret() }).sign(
        { sub: user.id, email: 'iss@example.com' },
        { expiresIn: '5m', ...opts },
      );

      expect((await call('GET', '/auth/me', { token: forged })).status).toBe(401);
    });

    it('rejects a stored refresh token that was not issued by auth-service', async () => {
      const { user } = await registerAndLogin('foreign-refresh@example.com');
      const foreign = new JwtService({ secret: getJwtSecret() }).sign(
        { sub: user.id, email: 'foreign-refresh@example.com', typ: 'refresh' },
        { expiresIn: '7d', issuer: 'someone-else' },
      );
      prisma.refreshTokens.push({
        id: 'rt-foreign',
        token: sha(foreign),
        userId: user.id,
        expiresAt: new Date(Date.now() + 60_000),
      });

      const res = await call('POST', '/auth/refresh', { body: { refreshToken: foreign } });

      expect(res.status).toBe(401);
    });
  });

  describe('refresh token edge cases', () => {
    /** Stores a refresh token string the way login would, so only the JWT checks can reject it. */
    function storeRow(userId: string, token: string) {
      prisma.refreshTokens.push({
        id: `rt-edge-${prisma.refreshTokens.length}`,
        token: sha(token),
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      });
    }

    it('rejects a refresh token signed with HS512 even when the secret is right and the row exists', async () => {
      const { user } = await registerAndLogin('refresh-hs512@example.com');
      const forged = new JwtService({ secret: getJwtSecret() }).sign(
        { sub: user.id, email: 'refresh-hs512@example.com', typ: 'refresh' },
        { algorithm: 'HS512', expiresIn: '7d', issuer: 'auth-service' },
      );
      storeRow(user.id, forged);

      const res = await call('POST', '/auth/refresh', { body: { refreshToken: forged } });

      expect(res.status).toBe(401);
      // Not mistaken for reuse: the user's real session survives.
      expect(prisma.refreshTokens.filter((r) => r.userId === user.id).length).toBeGreaterThan(1);
    });

    it('answers 401 for an expired refresh JWT whose row is still in the database', async () => {
      const { user } = await registerAndLogin('refresh-expired@example.com');
      const expired = new JwtService({ secret: getJwtSecret() }).sign(
        { sub: user.id, email: 'refresh-expired@example.com', typ: 'refresh' },
        { expiresIn: '-10s', issuer: 'auth-service' },
      );
      storeRow(user.id, expired);

      const res = await call('POST', '/auth/refresh', { body: { refreshToken: expired } });

      expect(res.status).toBe(401);
    });
  });

  describe('a family lock wait that times out', () => {
    const lockTimeout = () =>
      new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `55P03`.', {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code: '55P03', message: 'ERROR: canceling statement due to lock timeout' },
      });

    afterEach(() => prisma.setLockFailure(null));

    it('answers refresh with 409 and a retry message, leaves the row alone, and the same token works once the lock is free', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const { refreshToken, user } = await registerAndLogin('lock-timeout-refresh@example.com');
      prisma.setLockFailure(lockTimeout());

      const res = await call('POST', '/auth/refresh', { body: { refreshToken } });

      expect(res.status).toBe(409);
      expect(res.json).toEqual({
        statusCode: 409,
        message: 'Refresh already in progress, retry',
        error: 'Conflict',
      });
      const rows = prisma.refreshTokens.filter((r) => r.userId === user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].rotatedAt ?? null).toBeNull();

      prisma.setLockFailure(null);
      const retry = await call('POST', '/auth/refresh', { body: { refreshToken } });
      expect(retry.status).toBe(200);
      await purgeDone();
    });

    it('answers logout with 409 and a retry message, and keeps the family', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const { refreshToken, user } = await registerAndLogin('lock-timeout-logout@example.com');
      prisma.setLockFailure(lockTimeout());

      const res = await call('POST', '/auth/logout', { body: { refreshToken } });

      expect(res.status).toBe(409);
      expect(res.json).toEqual({
        statusCode: 409,
        message: 'Logout already in progress, retry',
        error: 'Conflict',
      });
      expect(prisma.refreshTokens.filter((r) => r.userId === user.id)).toHaveLength(1);
    });
  });

  it('stores only the SHA-256 hash of a refresh token, and the issued token still works', async () => {
    const { refreshToken, user } = await registerAndLogin('hashed@example.com');

    const rows = prisma.refreshTokens.filter((r) => r.userId === user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].token).toBe(sha(refreshToken));
    expect(rows[0].token).not.toBe(refreshToken);
    expect(rows[0].token).toMatch(/^[0-9a-f]{64}$/);
    expect((await call('POST', '/auth/refresh', { body: { refreshToken } })).status).toBe(200);
  });

  it('answers 401 for a refresh token that an old deploy stored as plaintext, and the user logs in again', async () => {
    const { refreshToken, user } = await registerAndLogin('plaintext@example.com');
    // Put the row back the way the previous version stored it.
    const row = prisma.refreshTokens.find((r) => r.userId === user.id);
    if (row) row.token = refreshToken;

    const res = await call('POST', '/auth/refresh', { body: { refreshToken } });

    expect(res.status).toBe(401);
    const login = await call('POST', '/auth/login', {
      body: { email: 'plaintext@example.com', password: 'correct-horse-battery' },
    });
    expect(login.status).toBe(200);
    expect((await call('POST', '/auth/refresh', { body: { refreshToken: login.json.refreshToken } })).status).toBe(
      200,
    );
  });

  it.each(['/auth/refresh', '/auth/logout'])(
    'answers %s with 400 when the refresh token is longer than 2048 characters',
    async (path) => {
      const res = await call('POST', path, { body: { refreshToken: 'a'.repeat(2049) } });

      expect(res.status).toBe(400);
    },
  );

  it("purges every user's expired refresh rows on login and on refresh", async () => {
    const a = await registerAndLogin('purge-a@example.com');
    const b = await registerAndLogin('purge-b@example.com');
    // Expired more than the one minute margin the purge keeps.
    const expiredRow = (id: string, userId: string) => ({
      id,
      token: `${id}-token`,
      userId,
      expiresAt: new Date(Date.now() - 120_000),
    });
    const ids = () => prisma.refreshTokens.map((r) => r.id);
    // A purge left over from the logins above would swallow the next start.
    await purgeDone();
    prisma.refreshTokens.push(expiredRow('old-a1', a.user.id), expiredRow('old-b1', b.user.id));

    const login = await call('POST', '/auth/login', {
      body: { email: 'purge-a@example.com', password: 'correct-horse-battery' },
    });

    expect(login.status).toBe(200);
    // The purge is not part of the request: wait for it before looking.
    await purgeDone();
    expect(ids()).not.toContain('old-a1');
    // Another user's expired row goes too: rotated rows stay until they
    // expire, so a per-user purge would leave inactive users' rows for ever.
    expect(ids()).not.toContain('old-b1');
    // The fresh tokens are never purged.
    expect(prisma.refreshTokens.filter((r) => r.userId === a.user.id)).toHaveLength(2);
    expect(prisma.refreshTokens.filter((r) => r.userId === b.user.id)).toHaveLength(1);

    prisma.refreshTokens.push(expiredRow('old-a2', a.user.id), expiredRow('old-b2', b.user.id));
    await purgeDone();
    const refreshed = await call('POST', '/auth/refresh', {
      body: { refreshToken: login.json.refreshToken },
    });

    expect(refreshed.status).toBe(200);
    await purgeDone();
    expect(ids()).not.toContain('old-a2');
    expect(ids()).not.toContain('old-b2');
    // A rotated row that has not expired yet is kept: it is what makes a
    // replay recognisable.
    expect(prisma.refreshTokens.some((r) => r.token === sha(login.json.refreshToken))).toBe(true);
  });
});
