/** Shortest secret accepted: 32 characters, so a short guessable value fails at startup. */
export const MIN_JWT_SECRET_LENGTH = 32;

/**
 * Fewest different characters a secret must contain, so 32 copies of a few characters fail at startup.
 * This and the placeholder and repeated-pattern checks are a heuristic: they catch obvious
 * placeholders only. Generate real secrets with `openssl rand -base64 48`.
 */
export const MIN_JWT_SECRET_DISTINCT_CHARS = 10;

type SecretName = 'JWT_SECRET' | 'SERVICE_JWT_SECRET';

/** A value containing one of these (compared in lower case) is a copied example, not a secret. */
const PLACEHOLDER_FRAGMENTS = [
  'replace-me',
  'replace_me',
  'replaceme',
  'change-me',
  'changeme',
  'changeit',
  'your-secret-key',
  'your-secret-here',
  'your_secret',
];

/** Values that are a placeholder only when they are the whole secret. A value wrapped in <...> is one too. */
const PLACEHOLDER_VALUES = ['secret'];

function isPlaceholder(secret: string): boolean {
  const value = secret.toLowerCase();
  return (
    PLACEHOLDER_VALUES.includes(value) ||
    (value.startsWith('<') && value.endsWith('>')) ||
    PLACEHOLDER_FRAGMENTS.some((fragment) => value.includes(fragment))
  );
}

/** True when the value is one block of up to 16 characters repeated, the last copy possibly cut short. */
function isRepeatedUnit(secret: string): boolean {
  for (let unit = 1; unit <= 16; unit++) {
    const repeated = secret.slice(0, unit).repeat(Math.ceil(secret.length / unit));
    if (repeated.slice(0, secret.length) === secret) {
      return true;
    }
  }
  return false;
}

function readSecret(name: SecretName): string {
  const secret = process.env[name];
  if (!secret) {
    throw new Error(
      `${name} is not set. Set it in .env (see .env.example); it must be at least ${MIN_JWT_SECRET_LENGTH} characters.`,
    );
  }
  if (secret !== secret.trim()) {
    throw new Error(
      `${name} has leading or trailing whitespace. Remove it; check the .env line for a stray space or newline.`,
    );
  }
  if (isPlaceholder(secret)) {
    throw new Error(
      `${name} is a placeholder value. Replace it with a generated secret, for example the output of openssl rand -base64 48.`,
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
  if (isRepeatedUnit(secret)) {
    throw new Error(
      `${name} is one short pattern repeated. Use a generated value, for example the output of openssl rand -base64 48.`,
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

/**
 * Returns the secret for SERVICE tokens, from `SERVICE_JWT_SECRET`. It is
 * separate from `JWT_SECRET` on purpose: only queue-worker (signs) and
 * notification-service (verifies) hold it, so no other service can mint a
 * service token, and a leaked user secret cannot mint one either. Same
 * fail-fast rules as `getJwtSecret`.
 */
export function getServiceJwtSecret(): string {
  return readSecret('SERVICE_JWT_SECRET');
}
