import {
  Injectable,
  Logger,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { USER_TOKEN_ISSUER } from './strategies/jwt.strategy';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import * as bcrypt from 'bcrypt';

/** `typ` claim on refresh tokens. User access tokens carry no `typ`. */
const REFRESH_TOKEN_TYP = 'refresh';

/** Rows deleted per purge statement, and statements per login or refresh. */
const PURGE_BATCH_SIZE = 1000;
const PURGE_MAX_BATCHES = 5;

/** Where a request came from, for log lines only. Never used for a decision. */
export interface RequestContext {
  ip?: string;
  userAgent?: string;
}

/** Longest client value written to a log line. */
const MAX_LOGGED_CLIENT_VALUE = 200;

/**
 * Make a client-supplied value safe for one log line: C0 and C1 control
 * characters, the Unicode line and paragraph separators (a newline of any
 * kind would start a forged log line) and the invisible and bidirectional
 * formatting characters listed in the class below (they hide text or reorder
 * it when the line is read)
 * become spaces, and the length is capped. The caller quotes the result with
 * JSON.stringify, so a quote in the value cannot close the field and start a
 * forged one.
 *
 * Node decodes HTTP header bytes as latin1, so a header value never holds a
 * code point above U+00FF: a UTF-8 U+202E arrives as the three code points
 * U+00E2, U+0080 and U+00AE. Within a header, the C1 range and U+00AD (soft
 * hyphen, invisible) are the reachable ones. The ranges above U+00FF guard
 * callers that pass a string that did not come from a header.
 */
const forLog = (value: string | undefined) =>
  (value ?? 'unknown')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .slice(0, MAX_LOGGED_CLIENT_VALUE);

/** The client part of a warning; empty without a context. */
const describeClient = (context?: RequestContext) =>
  context
    ? ` (ip ${JSON.stringify(forLog(context.ip))}, user agent ${JSON.stringify(forLog(context.userAgent))})`
    : '';

/**
 * True for the error Prisma raises when a raw statement is cancelled by
 * `lock_timeout`: a raw query error (P2010) that carries Postgres SQLSTATE
 * 55P03 in its meta.
 */
const isLockTimeout = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  err.code === 'P2010' &&
  (err.meta as { code?: unknown } | undefined)?.code === '55P03';

/**
 * Refresh tokens are stored as the hex SHA-256 of the token string, never the
 * string itself, so a leaked database (or backup) holds no usable token. The
 * tokens are long random-signed JWTs, so a plain hash needs no salt. 64 hex
 * characters fit the `token` text column and its unique index.
 */
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  /** The purge started by this instance that has not finished yet, if any. */
  private purgeInFlight: Promise<void> | null = null;

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
  ) {}

  /**
   * Register a new user
   */
  async register(registerDto: RegisterDto) {
    const { email, password } = registerDto;

    // Check if user already exists
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException('Email already registered');
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await this.prisma.user.create({
      data: {
        email,
        password: hashedPassword,
      },
      select: {
        id: true,
        email: true,
        createdAt: true,
      },
    });

    return {
      message: 'User registered successfully',
      user,
    };
  }

  /**
   * Login user and return JWT tokens
   */
  async login(loginDto: LoginDto) {
    const { email, password } = loginDto;

    // Find user
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Verify password
    const isPasswordValid = await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Generate tokens
    const tokens = await this.generateTokens(this.prisma, user.id, user.email);
    this.startPurge();

    return {
      message: 'Login successful',
      user: {
        id: user.id,
        email: user.email,
      },
      ...tokens,
    };
  }

  /**
   * Refresh access token using refresh token.
   *
   * Refresh tokens rotate in families (OAuth 2.0 Security BCP). Every login
   * starts a family; each refresh marks the presented row `rotatedAt` and
   * issues a successor in the same family.
   *
   * Presenting a token whose row is already rotated is reuse. The whole
   * family is deleted, a warning with the user id and family id is logged, and
   * the caller gets a 401. The thief's chain and the owner's chain die
   * together, and the user signs in again. Other families of the same user
   * (other devices) are not touched.
   *
   * Concurrent use of one refresh token counts as reuse too: of two parallel
   * refreshes one wins, and the loser finds the row already rotated and
   * revokes the family, including the winner's new token. There is no grace
   * window, because a grace window would let a thief who wins the race keep
   * the family. Clients must therefore single-flight their refresh (one in
   * flight per refresh token, shared by tabs). A sequential retry after a
   * lost response is reuse as well: the first call already rotated the token.
   *
   * Rotation and revocation of a family are serialised by a per-family
   * advisory lock. Without it, under READ COMMITTED a family delete that
   * waits on a row held by a concurrent rotation re-checks only the rows it
   * locked and never sees the successor the rotation inserts, so the thief
   * would keep a live token. The row is read again after the lock is taken,
   * because it may have changed or gone while waiting.
   *
   * A refresh that cannot get the family lock within 2 seconds (lock_timeout)
   * answers 409 and changes nothing; the client retries.
   *
   * A genuine refresh token with no row (removed by a logout or an earlier
   * revocation) is only a 401 and a warning: with no row there is no family
   * to revoke. Tokens are looked up by their SHA-256 hash.
   *
   * `context` (client address and user agent) is added to the warnings so a
   * revocation can be traced. It is only logged, and the token and its hash
   * never are.
   *
   * Revocation applies to refresh tokens only. An access token that was
   * already issued stays valid until its own expiry, 15 minutes by default.
   */
  async refreshTokens(refreshToken: string, context?: RequestContext) {
    // The token must be a genuine refresh token: valid signature and expiry,
    // and the `refresh` marker, so an access token cannot be replayed here.
    let claims: { sub?: string; typ?: string };
    try {
      claims = this.jwtService.verify(refreshToken, {
        algorithms: ['HS256'],
        issuer: USER_TOKEN_ISSUER,
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (claims.typ !== REFRESH_TOKEN_TYP || typeof claims.sub !== 'string') {
      throw new UnauthorizedException('Invalid refresh token');
    }
    const userId = claims.sub;

    // Rotation runs in one transaction, serialised per family by an advisory
    // lock (see the method comment). Consuming the old row is a conditional
    // update (rotatedAt must still be null); under the lock it cannot lose a
    // race, and a count other than 1 is kept as defence in depth.
    //
    // The transaction RETURNS its outcome and the 401 is thrown after it. An
    // exception inside the callback rolls the transaction back, which would
    // undo the family deletion on the reuse paths: the revocation has to
    // commit before the caller is refused.
    const tokenHash = hashToken(refreshToken);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const found = await tx.refreshToken.findUnique({
        where: { token: tokenHash },
        select: { id: true, familyId: true },
      });
      if (!found) {
        // A genuine refresh token with no row was removed by a logout or an
        // earlier revocation. With no row there is no family to revoke, so it
        // is logged and refused.
        return { kind: 'not-found' as const };
      }

      await this.lockFamily(tx, found.familyId, 'Refresh already in progress, retry');

      // Read again under the lock: a concurrent rotation or logout may have
      // changed the row, or removed it, while this request waited.
      const storedToken = await tx.refreshToken.findUnique({
        where: { id: found.id },
        include: { user: true },
      });
      if (!storedToken) {
        return { kind: 'not-found' as const };
      }

      if (storedToken.rotatedAt) {
        // Already exchanged once: reuse. Revoke the whole family. This is
        // checked before expiry, so an expired and rotated row is still reuse.
        await tx.refreshToken.deleteMany({
          where: { familyId: storedToken.familyId },
        });
        return { kind: 'reused' as const, familyId: storedToken.familyId };
      }

      // Defensive and unreachable in normal operation: the row's expiresAt is
      // the token's own exp, and verify() above already rejected an expired
      // JWT. It only matters if the two ever disagree. An expired row is never
      // marked rotated; the purge removes it. The caller gets the same 401 as
      // for every other refresh failure.
      if (storedToken.expiresAt < new Date()) {
        return { kind: 'expired' as const };
      }

      const { count } = await tx.refreshToken.updateMany({
        where: { id: storedToken.id, rotatedAt: null },
        data: { rotatedAt: new Date() },
      });
      if (count !== 1) {
        // Cannot happen under the lock. If it ever does, a concurrent refresh
        // rotated this row: reuse, by the strict reading of the BCP.
        await tx.refreshToken.deleteMany({
          where: { familyId: storedToken.familyId },
        });
        return { kind: 'reused' as const, familyId: storedToken.familyId };
      }

      const tokens = await this.generateTokens(
        tx,
        storedToken.user.id,
        storedToken.user.email,
        storedToken.familyId,
      );
      return { kind: 'rotated' as const, tokens };
    });

    // The user id, family id and client are logged, never the token or its hash.
    if (outcome.kind === 'not-found') {
      this.logger.warn(
        `Refresh token not found for user ${userId} (logged out or revoked)${describeClient(context)}`,
      );
    }
    if (outcome.kind === 'reused') {
      this.logger.warn(
        `Refresh token reuse for user ${userId}: family ${outcome.familyId} revoked${describeClient(context)}`,
      );
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (outcome.kind !== 'rotated') {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // The transaction has committed. The purge runs in the background, so the
    // caller never waits for it and a purge problem never fails a refresh.
    this.startPurge();

    return {
      message: 'Token refreshed successfully',
      ...outcome.tokens,
    };
  }

  /**
   * Logout user by revoking the refresh token's family.
   *
   * Any known token, rotated or not, deletes every row of its family, so the
   * session cannot be continued from an older or newer token of the chain.
   * An unknown token (already logged out or revoked) is a no-op success: a
   * second logout or a retry is not an error and the endpoint does not reveal
   * which tokens exist. The lookup and the delete run in one transaction under
   * the same per-family lock as rotation, so a refresh in flight cannot slip
   * a successor past the delete.
   *
   * Access tokens already issued stay valid until their own expiry, up to 15
   * minutes by default.
   */
  async logout(refreshToken: string) {
    const tokenHash = hashToken(refreshToken);
    await this.prisma.$transaction(async (tx) => {
      const storedToken = await tx.refreshToken.findUnique({
        where: { token: tokenHash },
        select: { familyId: true },
      });
      if (!storedToken) {
        return;
      }
      await this.lockFamily(tx, storedToken.familyId, 'Logout already in progress, retry');
      await tx.refreshToken.deleteMany({
        where: { familyId: storedToken.familyId },
      });
    });

    return {
      message: 'Logout successful',
    };
  }

  /**
   * Get current user from JWT payload
   */
  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  /**
   * Generate JWT access token and refresh token.
   *
   * `familyId` is given when rotating, so the new token joins the family of
   * the one it replaces. A login omits it and the database default starts a
   * new family.
   */
  private async generateTokens(
    db: Prisma.TransactionClient,
    userId: string,
    email: string,
    familyId?: string,
  ) {
    const payload = { sub: userId, email };

    // Generate access token (15 minutes)
    // Every token gets a random jwtid. Without it two tokens issued for the
    // same user in the same second are identical strings, and the unique
    // refresh_tokens.token column rejects the second one.
    const accessToken = this.jwtService.sign(payload, {
      expiresIn: process.env.JWT_EXPIRES_IN || '15m',
      issuer: USER_TOKEN_ISSUER,
      jwtid: randomUUID(),
    });

    // Generate refresh token (7 days)
    const refreshToken = this.jwtService.sign(
      { ...payload, typ: REFRESH_TOKEN_TYP },
      {
        expiresIn: process.env.REFRESH_TOKEN_EXPIRES_IN || '7d',
        issuer: USER_TOKEN_ISSUER,
        jwtid: randomUUID(),
      },
    );

    // The row expires when the token does (its exp claim), not after a fixed
    // 7 days, so changing REFRESH_TOKEN_EXPIRES_IN cannot leave rows that
    // outlive their JWT. Such rows are never read again: an expired JWT fails
    // at verify, before the lookup.
    const { exp } = this.jwtService.decode(refreshToken) as { exp: number };
    const expiresAt = new Date(exp * 1000);

    await db.refreshToken.create({
      data: {
        userId,
        // Only the hash is stored; the caller gets the token itself.
        token: hashToken(refreshToken),
        expiresAt,
        familyId,
      },
    });

    return {
      accessToken,
      refreshToken,
    };
  }

  /**
   * Serialise work on one token family until the transaction ends. Rotation
   * and revocation both take it, so a family delete always sees the successor
   * that a rotation inserted. `hashtext` maps the family id to an int; two
   * families sharing a hash only wait for each other, which is harmless.
   *
   * The wait is bounded by `lock_timeout` (2 seconds), which Postgres also
   * applies to advisory lock waits. `SET LOCAL` lasts until the transaction
   * ends, so the setting is put back to the default as soon as the lock is
   * held: only the advisory wait is bounded, and a later row lock wait (the
   * family delete, the rotation update) is not cut short by it. A wait that
   * runs out is answered with 409 and the caller retries: another request for
   * the same family is in progress. It is not a token problem, so it is
   * neither a 401 nor a revocation, and the transaction rolls back with
   * nothing changed. It is a 409 and not a 503 because the API gateway keeps
   * one circuit breaker per downstream service and counts 502, 503 and 504 as
   * failures, so one busy family would count against the whole auth service.
   * Without the bound a waiter would hold its pooled connection until the
   * Prisma interactive transaction timeout (5 seconds by default) cancelled
   * it.
   *
   * `DEFAULT` restores the session level default (the configuration file, the
   * role or the database setting), not "no limit". Nothing in this repo sets
   * one, so it is unset and there is no limit. A non-zero `lock_timeout` on
   * the role or the database would bound the later row waits again.
   *
   * After the reset, a row lock wait is bounded only by the Prisma interactive
   * transaction timeout (5 seconds by default; no explicit option is passed
   * here). A wait past it surfaces as a 500. One source is the purge batch,
   * which holds the expired rows it deletes for up to its 5 second
   * `statement_timeout`.
   *
   * The reset is a third round trip on purpose: it runs on the same
   * connection, so it costs well under a millisecond.
   *
   * `$executeRaw`, not `$queryRaw`: the function returns void, which
   * `$queryRaw` cannot deserialize, while `$executeRaw` discards the result.
   */
  private async lockFamily(tx: Prisma.TransactionClient, familyId: string, busyMessage: string) {
    await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
    try {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${familyId}))`;
    } catch (err) {
      if (!isLockTimeout(err)) throw err;
      this.logger.warn(`Timed out waiting for the lock of token family ${familyId}`);
      throw new ConflictException(busyMessage);
    }
    await tx.$executeRaw`SET LOCAL lock_timeout = DEFAULT`;
  }

  /**
   * Start a purge without waiting for it. Only one runs per instance: while
   * one is in flight another call does nothing, so a burst of logins cannot
   * pile up purges on the pool. purgeExpired catches its own failures, but its
   * catch block logs, and a logger that throws would reject the promise; the
   * final catch keeps that from becoming an unhandled rejection.
   */
  private startPurge() {
    if (this.purgeInFlight) return;
    this.purgeInFlight = this.purgeExpired()
      .catch(() => undefined)
      .finally(() => {
        this.purgeInFlight = null;
      });
  }

  /**
   * Delete expired rows of every user. It is started after a login or refresh
   * has committed, outside its transaction and without being awaited (see
   * startPurge). Rotated rows now stay until they expire, so a per-user purge
   * would let an inactive user's rows pile up for ever. The table is bounded
   * by the refresh token lifetime (7 days by default); the delete is served by
   * the expiresAt index and runs in small batches so it never holds a long
   * lock. Nothing else removes the rows (@nestjs/schedule is not a dependency
   * of this service).
   *
   * The batch is picked with FOR UPDATE SKIP LOCKED, so the purge never waits
   * for a row that a family delete or a rotation holds (no lock wait, so no
   * deadlock with them) and two purges on different instances take different
   * rows. Only rows that expired more than a minute ago are deleted. The
   * database clock is compared with `expiresAt`, which was computed from the
   * application clock, and a JWT verifies until its exp by the application
   * clock, so a database clock ahead by less than the margin cannot remove a
   * row whose token still verifies.
   *
   * Each batch runs in its own short transaction with `SET LOCAL
   * statement_timeout = '5s'`, so a stuck statement is cancelled and clears
   * `purgeInFlight` instead of blocking every later purge on this instance.
   *
   * Best effort: a failure is logged and swallowed, because a purge problem
   * must never fail a login or a refresh. `expiresAt` is a timestamp without
   * time zone holding UTC, so the clock is converted to UTC before comparing.
   */
  private async purgeExpired(): Promise<void> {
    try {
      for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
        const [, deleted] = await this.prisma.$transaction([
          this.prisma.$executeRaw`SET LOCAL statement_timeout = '5s'`,
          this.prisma.$executeRaw`
            DELETE FROM "refresh_tokens" WHERE "id" IN (
              SELECT "id" FROM "refresh_tokens"
              WHERE "expiresAt" < (now() AT TIME ZONE 'UTC') - interval '1 minute'
              ORDER BY "expiresAt" LIMIT ${PURGE_BATCH_SIZE}
              FOR UPDATE SKIP LOCKED
            )`,
        ]);
        if (deleted < PURGE_BATCH_SIZE) break;
      }
    } catch (err) {
      this.logger.warn(
        `Expired refresh token purge failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
