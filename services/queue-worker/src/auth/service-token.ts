import { createHmac } from 'crypto';
import { getJwtSecret } from './jwt-secret';

/** Audience the notification service requires on service tokens. */
export const NOTIFICATION_SERVICE_AUDIENCE = 'notification-service';

const base64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url');

/**
 * Signs a short-lived HS256 JWT with the shared `JWT_SECRET`, the same scheme
 * the other services verify with passport-jwt. The worker has no user token
 * of its own, so it identifies itself as a service with `typ: 'service'`,
 * a claim auth-service never puts in the tokens it issues to users, and the
 * token is addressed to the notification service with `aud`. Uses node:crypto
 * because this package has no JWT library.
 */
export function signServiceToken(
  secret: string = getJwtSecret(),
  ttlSeconds = 60,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      sub: 'queue-worker',
      typ: 'service',
      aud: NOTIFICATION_SERVICE_AUDIENCE,
      iat: now,
      exp: now + ttlSeconds,
    }),
  );
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}
