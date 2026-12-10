-- Locking note: a column with a volatile default (gen_random_uuid()) makes
-- Postgres rewrite the whole table, and the rewrite holds an ACCESS EXCLUSIVE
-- lock. The plain CREATE INDEX statements below block writes while they build.
-- Both are accepted because refresh_tokens stays small: rows live at most one
-- refresh token lifetime (7 days by default) before the purge removes them.

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "familyId" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
ADD COLUMN     "rotatedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "refresh_tokens_familyId_idx" ON "refresh_tokens"("familyId");

-- CreateIndex
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");

-- Hash the tokens that earlier versions stored as plaintext, so sessions that
-- exist at deploy time keep working. The application looks a token up by
-- createHash('sha256').update(token).digest('hex'): the SHA-256 of the token's
-- UTF-8 bytes as lower-case hex. sha256(bytea) is built in from PostgreSQL 11,
-- convert_to(..., 'UTF8') gives the same bytes Node hashes, and encode(..., 'hex')
-- gives lower-case hex, so this expression yields the same 64 characters.
-- The WHERE clause skips tokens that are already 64 lower-case hex characters, so
-- running the statement again leaves hashed rows unchanged instead of hashing the
-- hash. A JWT always contains dots, so a plaintext token never matches it.
UPDATE "refresh_tokens" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex') WHERE "token" !~ '^[0-9a-f]{64}$';
