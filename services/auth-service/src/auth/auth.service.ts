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
   * A missing row is logged, cause unknown. A genuine refresh token with no
   * row (a logout, a double submit or a replay look the same) gets a 401 and
   * a warning with the user id, and no other session is revoked. Reuse is not
   * told apart from those, so it is not contained. The trade-off: if a thief
   * rotates a stolen token before the owner does, the thief keeps a valid
   * chain until it expires or is logged out, and the owner's later attempt is
   * only a 401 and a warning. Revoking
   * the whole family on reuse (OAuth 2.0 Security BCP) needs a `familyId` or
   * `rotatedFromId` column, which the schema does not have; that change is
   * pending a decision and is not done.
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
    // conditional delete, so of two concurrent refreshes with the same token
    // exactly one sees count 1 and issues new tokens; the other gets 401
    // instead of a P2025 from deleting a row that is already gone.
    const outcome = await this.prisma.$transaction(async (tx) => {
      const storedToken = await tx.refreshToken.findUnique({
        where: { token: refreshToken },
        include: { user: true },
      });

      if (!storedToken) {
        // A genuine refresh token with no row was already rotated or logged
        // out. That is also what a harmless duplicate request after the
        // commit looks like, so the cause is unknown: it is logged as not
        // found and refused, never reported as proven reuse. Other sessions
        // of the user are left alone: without a token family (a familyId
        // column, not part of the schema) there is no way to tell the stolen
        // chain from the user's other devices, and revoking them all would
        // sign the user out everywhere on a double submit.
        return { kind: 'not-found' as const };
      }

      const { count } = await tx.refreshToken.deleteMany({
        where: { id: storedToken.id, token: refreshToken },
      });
      if (count !== 1) {
        return { kind: 'lost-race' as const };
      }

      if (storedToken.expiresAt < new Date()) {
        return { kind: 'expired' as const };
      }

      const tokens = await this.generateTokens(
        tx,
        storedToken.user.id,
        storedToken.user.email,
      );
      return { kind: 'rotated' as const, tokens };
    });

    // The user id is logged, never the token itself.
    if (outcome.kind === 'not-found') {
      this.logger.warn(
        `Refresh token not found for user ${userId} (reused, logged out or replayed)`,
      );
    }
    if (outcome.kind === 'lost-race') {
      this.logger.debug(`Refresh token for user ${userId} was consumed by a concurrent request`);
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
   * Logout user by deleting refresh token.
   *
   * Always succeeds, whether or not the token is known, so a second logout
   * (or a retry) is not an error and the endpoint does not reveal which
   * tokens exist. The delete is by token value, so there is no read followed
   * by a delete that could lose a race and throw P2025.
   */
  async logout(refreshToken: string) {
    await this.prisma.refreshToken.deleteMany({
      where: { token: refreshToken },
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
   * Generate JWT access token and refresh token
   */
  private async generateTokens(
    db: Prisma.TransactionClient,
    userId: string,
    email: string,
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
      },
    });

    // Purge this user's expired rows on every login and refresh. Nothing else
    // removes them (@nestjs/schedule is not a dependency of this service).
    await db.refreshToken.deleteMany({
      where: { userId, expiresAt: { lt: new Date() } },
    });

    return {
      accessToken,
      refreshToken,
    };
  }
}
