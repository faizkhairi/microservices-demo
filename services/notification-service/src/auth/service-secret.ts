import { getJwtSecret, getServiceJwtSecret } from './jwt-secret';

/**
 * Returns `SERVICE_JWT_SECRET`, and refuses to start when it is the same
 * value as `JWT_SECRET`.
 *
 * This is the one service that holds both secrets. If they were equal, a
 * user token and a service token would be signed with the same key, and the
 * `iss`, `aud` and `typ` checks would be the only thing keeping them apart.
 * The check lives here, not only in the Helm chart, so Compose, Kubernetes
 * manifests and plain `.env` files are covered too.
 */
export function getSeparateServiceJwtSecret(): string {
  const serviceSecret = getServiceJwtSecret();
  if (serviceSecret === getJwtSecret()) {
    throw new Error(
      'SERVICE_JWT_SECRET must be different from JWT_SECRET. Generate a second value with openssl rand -base64 48.',
    );
  }
  return serviceSecret;
}
