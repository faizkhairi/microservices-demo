import { ConflictException, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { getJwtSecret } from './jwt-secret';

/**
 * Runs the real AuthService against a real PostgreSQL, so what the mocked
 * specs can only pin (the advisory lock, the family delete, the purge
 * statement, the migration's hash expression) is executed by the database.
 *
 * It runs only when AUTH_PG_TEST_DATABASE_URL is set, and then needs a
 * database that `prisma migrate deploy` has already brought up to date. Use a
 * throwaway database: the purge deletes expired rows of every user, not only
 * the rows this file creates. The rows it creates are removed afterwards.
 *
 *   AUTH_PG_TEST_DATABASE_URL=postgresql://... npx jest src/auth/auth.service.pg.spec.ts
 */
const databaseUrl = process.env.AUTH_PG_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const HEX_64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PASSWORD = 'correct-horse-battery-staple';

/** Thrown inside a transaction to roll it back on purpose. */
class Rollback extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

suite('AuthService against a real PostgreSQL', () => {
  jest.setTimeout(30_000);

  let prisma: PrismaClient;
  let jwt: JwtService;
  let service: AuthService;
  const userIds: string[] = [];

  const makeUser = async () => {
    const email = `pg-spec-${randomUUID()}@example.test`;
    const user = await prisma.user.create({
      data: { email, password: await bcrypt.hash(PASSWORD, 4) },
    });
    userIds.push(user.id);
    return { id: user.id, email };
  };
  const login = async (email: string) => {
    const result = await service.login({ email, password: PASSWORD });
    // The purge login starts runs in the background: let it finish.
    await service['purgeInFlight'];
    return result;
  };
  const rowsOf = (userId: string) => prisma.refreshToken.findMany({ where: { userId } });
  const rowFor = (token: string) => prisma.refreshToken.findUnique({ where: { token: sha(token) } });
  const familyOf = async (token: string) => (await rowFor(token))?.familyId as string;

  /**
   * Runs `acquire` in a transaction of its own and keeps that transaction open
   * until `release` is called (it then commits and its locks go). It stands in
   * for another request that is in the middle of a rotation or revocation.
   * Resolves once `acquire` has finished, so the locks are held.
   */
  const holdTransaction = async (acquire: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let taken!: () => void;
    const lockTaken = new Promise<void>((resolve) => (taken = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await acquire(tx);
        taken();
        await released;
      },
      // Generous: the default 5 s would cancel a holder that waits for the test.
      { timeout: 15_000 },
    );
    // A holder that fails must not be reported as an unhandled rejection before
    // the test awaits `done` in its finally block, which rethrows the failure.
    done.catch(() => undefined);
    // If the holder fails before it has its locks, surface that instead of hanging.
    await Promise.race([lockTaken, done]);
    return { release, done };
  };

  /** The advisory lock of a family, as rotation and revocation take it. */
  const holdFamilyLock = (familyId: string) =>
    holdTransaction((tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${familyId}))`);

  /** A row lock on every row of a family, as a concurrent writer of those rows holds it. */
  const holdFamilyRows = (familyId: string) =>
    holdTransaction(
      (tx) => tx.$queryRaw`SELECT "id" FROM "refresh_tokens" WHERE "familyId" = ${familyId} FOR UPDATE`,
    );

  /**
   * Waits until a session is blocked on the advisory lock of this family
   * (pg_locks has a row that is not granted), so a test can assert "still
   * waiting" without guessing how long the request needs to reach the lock.
   *
   * pg_locks is cluster wide, so the poll is limited to this database and to
   * the family's key. `pg_advisory_xact_lock(int8)` stores the high 32 bits of
   * the key in `classid` and the low 32 bits in `objid`, with `objsubid` 1.
   * `hashtext` returns an int4, which widens to int8 with its sign, so both
   * halves are masked to 32 bits.
   */
  const waitForBlockedAdvisoryLock = async (familyId: string) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
        SELECT count(*) AS waiting FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND objsubid = 1
          AND classid = ((hashtext(${familyId})::bigint >> 32) & x'FFFFFFFF'::bigint)::oid
          AND objid = (hashtext(${familyId})::bigint & x'FFFFFFFF'::bigint)::oid`;
      if (Number(row.waiting) > 0) return;
      await sleep(20);
    }
    throw new Error('no session was waiting for the advisory lock of the family within 5 s');
  };

  /** Starts `call` and reports whether it has settled, without being awaited. */
  const track = <T>(call: Promise<T>) => {
    const state = { settled: false };
    const mark = () => {
      state.settled = true;
    };
    call.then(mark, mark);
    return state;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl as string } } });
    await prisma.$connect();
    // The same signing setup as AuthModule.
    jwt = new JwtService({
      secret: getJwtSecret(),
      verifyOptions: { algorithms: ['HS256'] },
      signOptions: { algorithm: 'HS256', expiresIn: '15m' },
    });
    service = new AuthService(prisma as unknown as PrismaService, jwt);
  });

  beforeEach(() => {
    // Reuse and not-found are logged as warnings; keep the test output clean.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (!prisma) return;
    await service['purgeInFlight'];
    // Rows go with their user (onDelete: Cascade).
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it('login stores the SHA-256 hex of the refresh token and starts a family', async () => {
    const { id, email } = await makeUser();

    const result = await login(email);

    const rows = await rowsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].token).toMatch(HEX_64);
    expect(rows[0].token).toBe(sha(result.refreshToken));
    expect(rows[0].token).not.toBe(result.refreshToken);
    expect(rows[0].familyId).toMatch(UUID);
    expect(rows[0].rotatedAt).toBeNull();
  });

  it('refresh rotates: the old row is marked rotated and the new row joins its family', async () => {
    const { id, email } = await makeUser();
    const first = await login(email);

    const second = await service.refreshTokens(first.refreshToken);
    await service['purgeInFlight'];

    const rows = await rowsOf(id);
    expect(rows).toHaveLength(2);
    const old = await rowFor(first.refreshToken);
    const successor = await rowFor(second.refreshToken);
    expect(old?.rotatedAt).toBeInstanceOf(Date);
    expect(successor?.rotatedAt).toBeNull();
    expect(successor?.familyId).toBe(old?.familyId);
  });

  it('reusing a rotated token answers 401 and deletes every row of its family, but not another family', async () => {
    const { id, email } = await makeUser();
    const first = await login(email);
    const otherDevice = await login(email);
    const second = await service.refreshTokens(first.refreshToken);
    const familyId = (await rowFor(first.refreshToken))?.familyId as string;

    await expect(service.refreshTokens(first.refreshToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    // The revocation committed before the 401 was thrown.
    expect(await prisma.refreshToken.count({ where: { familyId } })).toBe(0);
    expect(await rowFor(second.refreshToken)).toBeNull();
    const left = await rowsOf(id);
    expect(left.map((row) => row.token)).toEqual([sha(otherDevice.refreshToken)]);
  });

  it('two concurrent refreshes of one token: exactly one succeeds, and the family has no rows afterwards', async () => {
    const { email } = await makeUser();
    const first = await login(email);
    const familyId = (await rowFor(first.refreshToken))?.familyId as string;

    const results = await Promise.allSettled([
      service.refreshTokens(first.refreshToken),
      service.refreshTokens(first.refreshToken),
    ]);
    await service['purgeInFlight'];

    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result) => result.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(UnauthorizedException);
    // The loser took the family lock after the winner committed, saw the
    // rotated row, and revoked the family including the winner's successor.
    expect(await prisma.refreshToken.count({ where: { familyId } })).toBe(0);
  });

  describe('the per-family advisory lock', () => {
    it('refresh waits while another transaction holds the family lock, and finishes after it is released', async () => {
      const { id, email } = await makeUser();
      const first = await login(email);
      const familyId = await familyOf(first.refreshToken);
      const holder = await holdFamilyLock(familyId);
      let call: Promise<{ refreshToken: string }> | undefined;
      try {
        call = service.refreshTokens(first.refreshToken);
        const state = track(call);

        await waitForBlockedAdvisoryLock(familyId);

        expect(state.settled).toBe(false);
        // Nothing was changed while it waited.
        expect((await rowFor(first.refreshToken))?.rotatedAt).toBeNull();
        expect(await rowsOf(id)).toHaveLength(1);
      } finally {
        holder.release();
        await holder.done;
      }

      const second = await (call as Promise<{ refreshToken: string }>);
      await service['purgeInFlight'];
      expect((await rowFor(first.refreshToken))?.rotatedAt).toBeInstanceOf(Date);
      expect((await rowFor(second.refreshToken))?.rotatedAt).toBeNull();
      expect(await rowsOf(id)).toHaveLength(2);
    });

    it('logout waits while another transaction holds the family lock, and deletes the family after it is released', async () => {
      const { id, email } = await makeUser();
      const first = await login(email);
      const familyId = await familyOf(first.refreshToken);
      const holder = await holdFamilyLock(familyId);
      let call: Promise<{ message: string }> | undefined;
      try {
        call = service.logout(first.refreshToken);
        const state = track(call);

        await waitForBlockedAdvisoryLock(familyId);

        expect(state.settled).toBe(false);
        expect(await rowsOf(id)).toHaveLength(1);
      } finally {
        holder.release();
        await holder.done;
      }

      await expect(call).resolves.toEqual({ message: 'Logout successful' });
      expect(await rowsOf(id)).toHaveLength(0);
    });

    it('reuse of a rotated token racing a refresh of its successor leaves no row of the family and no usable token', async () => {
      // The two calls can take the lock in either order, so run several rounds.
      for (let round = 0; round < 6; round++) {
        const { email } = await makeUser();
        const r1 = await login(email);
        const r2 = await service.refreshTokens(r1.refreshToken);
        await service['purgeInFlight'];
        const familyId = await familyOf(r1.refreshToken);

        const results = await Promise.allSettled([
          service.refreshTokens(r1.refreshToken),
          service.refreshTokens(r2.refreshToken),
        ]);
        await service['purgeInFlight'];

        // R1 is already rotated, so presenting it is always reuse.
        expect(results[0].status).toBe('rejected');
        expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(UnauthorizedException);
        // R2 either lost (the family was gone) or won and its successor was
        // revoked by the reuse that followed.
        if (results[1].status === 'rejected') {
          expect(results[1].reason).toBeInstanceOf(UnauthorizedException);
        }
        expect(await prisma.refreshToken.count({ where: { familyId } })).toBe(0);
        for (const result of results) {
          if (result.status === 'fulfilled') {
            // A call that succeeded must not hand out a token that still works.
            expect(await rowFor(result.value.refreshToken)).toBeNull();
          }
        }
      }
    });

    it('a refresh that cannot get the lock within lock_timeout answers 409 and leaves the token row unchanged', async () => {
      const { email } = await makeUser();
      const first = await login(email);
      const holder = await holdFamilyLock(await familyOf(first.refreshToken));
      // The holder keeps the lock for 3 s, longer than the 2 s lock_timeout.
      const timer = setTimeout(holder.release, 3_000);
      try {
        const startedAt = Date.now();
        const error = await service.refreshTokens(first.refreshToken).catch((err) => err);
        const waited = Date.now() - startedAt;

        expect(error).toBeInstanceOf(ConflictException);
        expect(error.getStatus()).toBe(409);
        // It gave up at lock_timeout, while the holder still had the lock.
        expect(waited).toBeGreaterThanOrEqual(1_800);
        expect(waited).toBeLessThan(3_000);
        const row = await rowFor(first.refreshToken);
        expect(row?.rotatedAt).toBeNull();
        expect(await prisma.refreshToken.count({ where: { familyId: row?.familyId } })).toBe(1);
      } finally {
        clearTimeout(timer);
        holder.release();
        await holder.done;
      }

      // Nothing was consumed: the same token refreshes once the lock is free.
      await expect(service.refreshTokens(first.refreshToken)).resolves.toMatchObject({
        message: 'Token refreshed successfully',
      });
    });

    it('a logout that cannot get the lock within lock_timeout answers 409 and deletes nothing', async () => {
      const { id, email } = await makeUser();
      const first = await login(email);
      const holder = await holdFamilyLock(await familyOf(first.refreshToken));
      const timer = setTimeout(holder.release, 3_000);
      try {
        const error = await service.logout(first.refreshToken).catch((err) => err);

        expect(error).toBeInstanceOf(ConflictException);
        expect(await rowsOf(id)).toHaveLength(1);
      } finally {
        clearTimeout(timer);
        holder.release();
        await holder.done;
      }
    });

    it('after the family lock is held, a wait for a row lock is not cut short by lock_timeout: refresh rotates', async () => {
      const { email } = await makeUser();
      const first = await login(email);
      const holder = await holdFamilyRows(await familyOf(first.refreshToken));
      // The row lock outlasts the 2 s lock_timeout by a full second, so the limit would fire if
      // it was still set, and it is released before the 5 s Prisma transaction timeout of the
      // call under test.
      const timer = setTimeout(holder.release, 3_000);
      let second: { refreshToken: string } | undefined;
      try {
        const startedAt = Date.now();
        second = await service.refreshTokens(first.refreshToken);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_000);
      } finally {
        clearTimeout(timer);
        holder.release();
        await holder.done;
      }

      await service['purgeInFlight'];
      expect((await rowFor(first.refreshToken))?.rotatedAt).toBeInstanceOf(Date);
      expect((await rowFor((second as { refreshToken: string }).refreshToken))?.rotatedAt).toBeNull();
    });

    it('after the family lock is held, a wait for a row lock is not cut short by lock_timeout: logout deletes the family', async () => {
      const { id, email } = await makeUser();
      const first = await login(email);
      const holder = await holdFamilyRows(await familyOf(first.refreshToken));
      // Held 1 s past the 2 s lock_timeout, as in the refresh test above.
      const timer = setTimeout(holder.release, 3_000);
      try {
        const startedAt = Date.now();
        await expect(service.logout(first.refreshToken)).resolves.toEqual({
          message: 'Logout successful',
        });
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_000);
      } finally {
        clearTimeout(timer);
        holder.release();
        await holder.done;
      }

      expect(await rowsOf(id)).toHaveLength(0);
    });
  });

  it('logout deletes the family, rotated rows included', async () => {
    const { id, email } = await makeUser();
    const first = await login(email);
    const second = await service.refreshTokens(first.refreshToken);
    await service['purgeInFlight'];
    expect(await rowsOf(id)).toHaveLength(2);

    await expect(service.logout(second.refreshToken)).resolves.toEqual({
      message: 'Logout successful',
    });

    expect(await rowsOf(id)).toHaveLength(0);
  });

  it('the purge deletes rows that expired more than a minute ago and keeps the rest', async () => {
    const { id } = await makeUser();
    const now = Date.now();
    const add = (name: string, expiresAt: Date) =>
      prisma.refreshToken.create({
        data: { userId: id, token: `${name}-${randomBytes(8).toString('hex')}`, expiresAt },
      });
    const longExpired = await add('long-expired', new Date(now - 2 * 60_000));
    const justExpired = await add('just-expired', new Date(now - 30_000));
    const live = await add('live', new Date(now + 60 * 60_000));

    await service['purgeExpired']();

    const left = (await rowsOf(id)).map((row) => row.id).sort();
    expect(left).toEqual([justExpired.id, live.id].sort());
    expect(left).not.toContain(longExpired.id);
  });

  it('the purge compares in UTC when the session time zone is not UTC', async () => {
    const { id } = await makeUser();
    const now = Date.now();
    const add = (name: string, expiresAt: Date) =>
      prisma.refreshToken.create({
        data: { userId: id, token: `${name}-${randomBytes(8).toString('hex')}`, expiresAt },
      });
    const longExpired = await add('tz-long-expired', new Date(now - 2 * 60_000));
    const justExpired = await add('tz-just-expired', new Date(now - 30_000));
    const live = await add('tz-live', new Date(now + 60 * 60_000));

    // One connection, so the SET below applies to every statement the purge runs.
    const url = new URL(databaseUrl as string);
    url.searchParams.set('connection_limit', '1');
    const zoned = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    try {
      await zoned.$connect();
      await zoned.$executeRaw`SET TIME ZONE 'Asia/Kuala_Lumpur'`;
      const [setting] = await zoned.$queryRaw<{ zone: string }[]>`
        SELECT current_setting('TimeZone') AS zone`;
      expect(setting.zone).toBe('Asia/Kuala_Lumpur');
      const zonedService = new AuthService(zoned as unknown as PrismaService, jwt);

      await zonedService['purgeExpired']();
    } finally {
      await zoned.$disconnect();
    }

    // A session that is 8 hours ahead of UTC must not move the cutoff: the row
    // that expires in an hour stays, and so does the one inside the margin.
    const left = (await rowsOf(id)).map((row) => row.id).sort();
    expect(left).toEqual([justExpired.id, live.id].sort());
    expect(left).not.toContain(longExpired.id);
  });

  describe('the migration that hashes existing plaintext tokens', () => {
    it('the SQL expression gives the same hex as the application hash, for non-ASCII input too', async () => {
      const samples = [
        'header.payload.signature',
        'eyJhbGciOiJIUzI1NiJ9.héllo-wörld-✓-日本語.sig',
      ];

      for (const sample of samples) {
        const rows = await prisma.$queryRaw<{ hash: string }[]>`
          SELECT encode(sha256(convert_to(${sample}::text, 'UTF8')), 'hex') AS hash`;
        expect(rows[0].hash).toBe(sha(sample));
      }
    });

    it('the UPDATE statement in migration.sql hashes a plaintext row, and running it again leaves a hashed row unchanged', async () => {
      const migration = readFileSync(
        join(
          __dirname,
          '../../prisma/migrations/20261210033300_add_refresh_token_family/migration.sql',
        ),
        'utf8',
      );
      const update = migration.split('\n').find((line) => line.startsWith('UPDATE "refresh_tokens"'));
      expect(update).toBeDefined();
      const { id } = await makeUser();
      const plaintext = `plaintext-${randomUUID()}`;
      const alreadyHashed = sha(`already-hashed-${randomUUID()}`);

      // Run the file's own statement twice, then roll everything back: it
      // rewrites every row of the table, and this test must not change other
      // rows. The second run must leave the hashed rows as they are.
      await expect(
        prisma.$transaction(async (tx) => {
          const expiresAt = new Date(Date.now() + 60_000);
          await tx.refreshToken.create({ data: { userId: id, token: plaintext, expiresAt } });
          await tx.refreshToken.create({ data: { userId: id, token: alreadyHashed, expiresAt } });
          const tokens = async () =>
            (await tx.refreshToken.findMany({ where: { userId: id } })).map((row) => row.token).sort();

          // A static statement read from this repository, with no input.
          await tx.$executeRawUnsafe(update as string);
          expect(await tokens()).toEqual([sha(plaintext), alreadyHashed].sort());

          await tx.$executeRawUnsafe(update as string);
          expect(await tokens()).toEqual([sha(plaintext), alreadyHashed].sort());
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);

      expect(await rowsOf(id)).toHaveLength(0);
    });
  });
});
