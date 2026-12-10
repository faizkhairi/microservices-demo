import { Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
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

suite('AuthService against a real PostgreSQL', () => {
  jest.setTimeout(30_000);

  let prisma: PrismaClient;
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

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl as string } } });
    await prisma.$connect();
    // The same signing setup as AuthModule.
    const jwt = new JwtService({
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

    it('the UPDATE statement in migration.sql turns a plaintext row into the application hash', async () => {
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

      // Run the file's own statement, then roll everything back: it rewrites
      // every row of the table, and this test must not change other rows.
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.refreshToken.create({
            data: { userId: id, token: plaintext, expiresAt: new Date(Date.now() + 60_000) },
          });
          // A static statement read from this repository, with no input.
          await tx.$executeRawUnsafe(update as string);
          const row = await tx.refreshToken.findFirst({ where: { userId: id } });
          expect(row?.token).toBe(sha(plaintext));
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);

      expect(await rowsOf(id)).toHaveLength(0);
    });
  });
});
