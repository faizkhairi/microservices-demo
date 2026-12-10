import {
  Injectable,
  Logger,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { USER_TOKEN_ISSUER } from './strategies/jwt.strategy';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import * as bcrypt from 'bcrypt';

/** `typ` claim on refresh tokens. User access tokens carry no `typ`. */
const REFRESH_TOKEN_TYP = 'refresh';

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
   * flight per refresh token, shared by tabs).
   *
   * A genuine refresh token with no row (purged after expiry, or removed by
   * a logout or an earlier revocation) is only a 401 and a warning: with no
   * row there is no family to revoke.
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

    // Rotation runs in one transaction. Consuming the old row is a
    // conditional update (rotatedAt must still be null), so of two concurrent
    // refreshes with the same token exactly one sees count 1 and issues new
    // tokens; the other is treated as reuse.
    //
    // The transaction RETURNS its outcome and the 401 is thrown after it. An
    // exception inside the callback rolls the transaction back, which would
    // undo the family deletion on the reuse paths: the revocation has to
    // commit before the caller is refused.
    const outcome = await this.prisma.$transaction(async (tx) => {
      const storedToken = await tx.refreshToken.findUnique({
        where: { token: refreshToken },
        include: { user: true },
      });

      if (!storedToken) {
        // A genuine refresh token with no row was purged after expiry or
        // removed by a logout or an earlier revocation. With no row there is
        // no family to revoke, so it is logged and refused.
        return { kind: 'not-found' as const };
      }

      if (storedToken.rotatedAt) {
        // Already exchanged once: reuse. Revoke the whole family.
        await tx.refreshToken.deleteMany({
          where: { familyId: storedToken.familyId },
        });
        return { kind: 'reused' as const, familyId: storedToken.familyId };
      }

      const { count } = await tx.refreshToken.updateMany({
        where: { id: storedToken.id, rotatedAt: null },
        data: { rotatedAt: new Date() },
      });
      if (count !== 1) {
        // A concurrent refresh rotated this row after we read it. Strict
        // reading of the BCP: that is reuse as well.
        await tx.refreshToken.deleteMany({
          where: { familyId: storedToken.familyId },
        });
        return { kind: 'reused' as const, familyId: storedToken.familyId };
      }

      if (storedToken.expiresAt < new Date()) {
        return { kind: 'expired' as const };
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
        `Refresh token not found for user ${userId} (logged out, revoked or purged)`,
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
   * An unknown token (already logged out, revoked or purged) is a no-op
   * success: a second logout or a retry is not an error and the endpoint does
   * not reveal which tokens exist. The family delete is by familyId, so a row
   * removed between the lookup and the delete is not an error either.
   *
   * Access tokens already issued stay valid until their own expiry, up to 15
   * minutes by default.
   */
  async logout(refreshToken: string) {
    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      select: { familyId: true },
    });

    if (storedToken) {
      await this.prisma.refreshToken.deleteMany({
        where: { familyId: storedToken.familyId },
      });
    }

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
        token: refreshToken,
        expiresAt,
        familyId,
      },
    });

    // Purge every expired row on each login and refresh, not only this
    // user's. Rotated rows now stay until they expire, so a per-user purge
    // would let an inactive user's rows pile up for ever. The set is bounded
    // by the refresh token lifetime (7 days by default) and the delete is
    // served by the expiresAt index. Nothing else removes them
    // (@nestjs/schedule is not a dependency of this service).
    await db.refreshToken.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });

    return {
      accessToken,
      refreshToken,
    };
  }
}
