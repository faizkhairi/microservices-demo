import { createHmac } from 'crypto';
import { getServiceJwtSecret } from './jwt-secret';

/** Issuer the notification service requires on service tokens. */
export const SERVICE_TOKEN_ISSUER = 'queue-worker';

/** Audience the notification service requires on service tokens. */
export const NOTIFICATION_SERVICE_AUDIENCE = 'notification-service';

const base64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url');

/**
 * Signs a short-lived HS256 JWT with `SERVICE_JWT_SECRET`, which only this
 * worker and the notification service hold (it is not the user-token
 * `JWT_SECRET`, so a service that can verify user tokens cannot mint these).
 * The worker has no user token of its own, so it identifies itself as a
 * service: `iss: 'queue-worker'`, `typ: 'service'`, and `aud` addressed to
 * the notification service. Uses node:crypto
 * because this package has no JWT library.
 */
export function signServiceToken(
  secret: string = getServiceJwtSecret(),
  ttlSeconds = 60,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iss: SERVICE_TOKEN_ISSUER,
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
