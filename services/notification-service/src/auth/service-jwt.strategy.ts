import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { getJwtSecret } from './jwt-secret';

/** Value of the `typ` claim on tokens that internal services sign for themselves. */
export const SERVICE_TOKEN_TYP = 'service';

/** Audience a service token must be minted for to be accepted here. */
export const SERVICE_TOKEN_AUDIENCE = 'notification-service';

export interface ServiceJwtPayload {
  sub: string;
  typ?: string;
  aud?: string | string[];
  iat: number;
  exp: number;
}

/**
 * Strategy for service-to-service routes (`AuthGuard('service-jwt')`). It
 * accepts only HS256 tokens that carry `typ: 'service'` and
 * `aud: 'notification-service'`. The default `jwt` strategy does the opposite
 * and rejects every token that has a `typ` claim, so the two kinds of token
 * can never be used on each other's routes.
 */
@Injectable()
export class ServiceJwtStrategy extends PassportStrategy(Strategy, 'service-jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: getJwtSecret(),
      algorithms: ['HS256'],
      audience: SERVICE_TOKEN_AUDIENCE,
    });
  }

  async validate(payload: ServiceJwtPayload) {
    if (payload.typ !== SERVICE_TOKEN_TYP) {
      throw new UnauthorizedException('Not a service token');
    }
    return { service: payload.sub, typ: payload.typ };
  }
}
