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
    await this.purgeExpired();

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
   * A genuine refresh token with no row (removed by a logout or an earlier
   * revocation) is only a 401 and a warning: with no row there is no family
   * to revoke. Tokens are looked up by their SHA-256 hash.
   *
   * Revocation applies to refresh tokens only. An access token that was
   * already issued stays valid until its own expiry, 15 minutes by default.
   */
  async refreshTokens(refreshToken: string) {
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

      await this.lockFamily(tx, found.familyId);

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

      // Defence in depth: verify() above already rejects an expired JWT, and
      // the row expires with it. This only matters if the stored expiry and
      // the token's own exp ever disagree. An expired row is never marked
      // rotated; the purge removes it.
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

    // The user id and family id are logged, never the token itself.
    if (outcome.kind === 'not-found') {
      this.logger.warn(
        `Refresh token not found for user ${userId} (logged out or revoked)`,
      );
    }
    if (outcome.kind === 'reused') {
      this.logger.warn(
        `Refresh token reuse for user ${userId}: family ${outcome.familyId} revoked`,
      );
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (outcome.kind === 'expired') {
      throw new UnauthorizedException('Refresh token expired');
    }
    if (outcome.kind !== 'rotated') {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // After the commit and best effort: a purge problem never fails a refresh.
    await this.purgeExpired();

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
      await this.lockFamily(tx, storedToken.familyId);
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
   * `$executeRaw`, not `$queryRaw`: the function returns void, which
   * `$queryRaw` cannot deserialize, while `$executeRaw` discards the result.
   */
  private async lockFamily(tx: Prisma.TransactionClient, familyId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${familyId}))`;
  }

  /**
   * Delete expired rows of every user, after the login or refresh has
   * committed and outside its transaction. Rotated rows now stay until they
   * expire, so a per-user purge would let an inactive user's rows pile up for
   * ever. The table is bounded by the refresh token lifetime (7 days by
   * default); the delete is served by the expiresAt index and runs in small
   * batches so it never holds a long lock. Nothing else removes the rows
   * (@nestjs/schedule is not a dependency of this service).
   *
   * Best effort: a failure is logged and swallowed, because a purge problem
   * must never fail a login or a refresh. `expiresAt` is a timestamp without
   * time zone holding UTC, so the clock is converted to UTC before comparing.
   */
  private async purgeExpired() {
    try {
      for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
        const deleted = await this.prisma.$executeRaw`
          DELETE FROM "refresh_tokens" WHERE "id" IN (
            SELECT "id" FROM "refresh_tokens"
            WHERE "expiresAt" < (now() AT TIME ZONE 'UTC') LIMIT ${PURGE_BATCH_SIZE}
          )`;
        if (deleted < PURGE_BATCH_SIZE) break;
      }
    } catch (err) {
      this.logger.warn(
        `Expired refresh token purge failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
