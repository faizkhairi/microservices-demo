-- Locking note: a column with a volatile default (gen_random_uuid()) makes
-- Postgres rewrite the whole table, and the rewrite holds an ACCESS EXCLUSIVE
-- lock. The plain CREATE INDEX statements below block writes while they build.
-- Both are accepted because refresh_tokens stays small: rows live at most one
-- refresh token lifetime (7 days by default) before the purge removes them.

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "familyId" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
ADD COLUMN     "rotatedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "refresh_tokens_familyId_idx" ON "refresh_tokens"("familyId");

-- CreateIndex
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");

