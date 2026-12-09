/** Shortest JWT secret accepted: 32 characters, so a short guessable value fails at startup. */
export const MIN_JWT_SECRET_LENGTH = 32;

/**
 * Returns the shared JWT signing secret from `JWT_SECRET`.
 *
 * There is deliberately no default. A built-in fallback would let anyone who
 * has read the source mint tokens for a deployment that forgot to set the
 * variable, so a missing or short value stops the service instead. It is
 * called while modules and strategies are set up, so the process fails
 * during start-up and not on the first request.
 */
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      `JWT_SECRET is not set. Set it in .env (see .env.example); it must be at least ${MIN_JWT_SECRET_LENGTH} characters.`,
    );
  }
  if (secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET is too short (${secret.length} characters). Use at least ${MIN_JWT_SECRET_LENGTH}.`,
    );
  }
  return secret;
}
