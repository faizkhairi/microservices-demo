import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { getSeparateServiceJwtSecret } from './service-secret';

/** Value of the `typ` claim on tokens that internal services sign for themselves. */
export const SERVICE_TOKEN_TYP = 'service';

/** `iss` claim of service tokens. Only queue-worker signs them. */
export const SERVICE_TOKEN_ISSUER = 'queue-worker';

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
 * accepts only HS256 tokens signed with `SERVICE_JWT_SECRET` that carry
 * `iss: 'queue-worker'`, `aud: 'notification-service'` and `typ: 'service'`.
 * The default `jwt` strategy uses a different secret and issuer and rejects
 * every token that has a `typ` claim, so the two kinds of token can never be
 * used on each other's routes. It also refuses to start when
 * `SERVICE_JWT_SECRET` equals `JWT_SECRET`.
 */
@Injectable()
export class ServiceJwtStrategy extends PassportStrategy(Strategy, 'service-jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: getSeparateServiceJwtSecret(),
      algorithms: ['HS256'],
      audience: SERVICE_TOKEN_AUDIENCE,
      issuer: SERVICE_TOKEN_ISSUER,
    });
  }

  async validate(payload: ServiceJwtPayload) {
    if (payload.typ !== SERVICE_TOKEN_TYP) {
      throw new UnauthorizedException('Not a service token');
    }
    return { service: payload.sub, typ: payload.typ };
  }
}
