/** Shortest secret accepted: 32 characters, so a short guessable value fails at startup. */
export const MIN_JWT_SECRET_LENGTH = 32;

/** Fewest different characters a secret must contain, so 32 copies of one character fail at startup. */
export const MIN_JWT_SECRET_DISTINCT_CHARS = 8;

type SecretName = 'JWT_SECRET' | 'SERVICE_JWT_SECRET';

function readSecret(name: SecretName): string {
  const secret = process.env[name];
  if (!secret) {
    throw new Error(
      `${name} is not set. Set it in .env (see .env.example); it must be at least ${MIN_JWT_SECRET_LENGTH} characters.`,
    );
  }
  if (secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `${name} is too short (${secret.length} characters). Use at least ${MIN_JWT_SECRET_LENGTH}.`,
    );
  }
  if (new Set(secret).size < MIN_JWT_SECRET_DISTINCT_CHARS) {
    throw new Error(
      `${name} has too few distinct characters (${new Set(secret).size}). Use at least ${MIN_JWT_SECRET_DISTINCT_CHARS} different characters, for example the output of openssl rand -base64 48.`,
    );
  }
  return secret;
}

/**
 * Returns the secret that signs and verifies USER tokens, from `JWT_SECRET`.
 * Only auth-service signs with it; the other services only verify.
 *
 * There is deliberately no default. A built-in fallback would let anyone who
 * has read the source mint tokens for a deployment that forgot to set the
 * variable, so a missing or short value stops the service instead. It is
 * called while modules and strategies are set up, so the process fails
 * during start-up and not on the first request.
 */
export function getJwtSecret(): string {
  return readSecret('JWT_SECRET');
}
