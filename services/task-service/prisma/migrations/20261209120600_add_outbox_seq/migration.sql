-- DropIndex
DROP INDEX "outbox_events_sentAt_failedAt_nextAttemptAt_createdAt_idx";

-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN     "seq" BIGSERIAL NOT NULL;

-- Backfill: ADD COLUMN numbers existing rows in physical order. Renumber them
-- in the order the relay used until now, (createdAt, id), so pending rows keep
-- their relative order. The sequence was just created and handed out exactly
-- 1..N, so this is a permutation of those values and the sequence stays valid.
UPDATE "outbox_events" AS o
SET "seq" = r."rn"
FROM (
    SELECT "id", row_number() OVER (ORDER BY "createdAt", "id") AS "rn"
    FROM "outbox_events"
) AS r
WHERE o."id" = r."id";

-- CreateIndex
CREATE INDEX "outbox_events_sentAt_failedAt_nextAttemptAt_seq_idx" ON "outbox_events"("sentAt", "failedAt", "nextAttemptAt", "seq");

-- CreateIndex
CREATE INDEX "outbox_events_aggregateId_seq_idx" ON "outbox_events"("aggregateId", "seq");
