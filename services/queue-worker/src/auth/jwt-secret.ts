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
 * Returns the secret for SERVICE tokens, from `SERVICE_JWT_SECRET`. It is
 * separate from `JWT_SECRET` on purpose: only queue-worker (signs) and
 * notification-service (verifies) hold it, so no other service can mint a
 * service token, and a leaked user secret cannot mint one either. There is
 * deliberately no default: a missing, short or weak value stops the process
 * at start-up (main.ts calls this before anything else).
 */
export function getServiceJwtSecret(): string {
  return readSecret('SERVICE_JWT_SECRET');
}
