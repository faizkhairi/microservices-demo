import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { getJwtSecret } from '../jwt-secret';

/** `iss` claim of user tokens. Only auth-service issues them. */
export const USER_TOKEN_ISSUER = 'auth-service';

export interface JwtPayload {
  sub: string; // userId
  email: string;
  /** Absent on user access tokens; `refresh` and `service` mark the other kinds. */
  typ?: string;
  iat: number;
  exp: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: getJwtSecret(),
      algorithms: ['HS256'],
      issuer: USER_TOKEN_ISSUER,
    });
  }

  async validate(payload: JwtPayload) {
    // Only user access tokens (no typ claim) are accepted here. Refresh and
    // service tokens share the secret but are for other routes.
    if (payload.typ !== undefined) {
      throw new UnauthorizedException('Not a user access token');
    }
    // A token without a usable subject would reach queries as `userId: undefined`,
    // which Prisma and the search filter treat as no filter at all.
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new UnauthorizedException('Token has no subject');
    }

    // Verify user still exists
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Return user object that will be attached to request
    return {
      userId: payload.sub,
      email: payload.email,
    };
  }
}
