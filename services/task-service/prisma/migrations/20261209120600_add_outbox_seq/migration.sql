-- DropIndex
DROP INDEX "outbox_events_sentAt_failedAt_nextAttemptAt_createdAt_idx";

-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN     "seq" BIGSERIAL NOT NULL;

-- Backfill: ADD COLUMN numbers existing rows in physical order. Renumber them
-- in the order the relay used until now, (createdAt, id), so pending rows keep
-- their relative order.
--
-- seq is also the Elasticsearch external version search-service writes with.
-- A task document indexed before this change carries an internal version equal
-- to its number of writes, and Elasticsearch rejects any write whose external
-- version is not above it. Starting seq at 1000000000 keeps every event above
-- those small write counts, so the first event of an existing task is not
-- dropped as stale.
UPDATE "outbox_events" AS o
SET "seq" = 1000000000 + r."rn"
FROM (
    SELECT "id", row_number() OVER (ORDER BY "createdAt", "id") AS "rn"
    FROM "outbox_events"
) AS r
WHERE o."id" = r."id";

-- The next value is 1000000001 on an empty table, or one above the last
-- renumbered row.
SELECT setval(
    pg_get_serial_sequence('outbox_events', 'seq'),
    1000000000 + (SELECT COUNT(*) FROM "outbox_events"),
    true
);

-- CreateIndex
CREATE INDEX "outbox_events_sentAt_failedAt_nextAttemptAt_seq_idx" ON "outbox_events"("sentAt", "failedAt", "nextAttemptAt", "seq");

-- CreateIndex
CREATE INDEX "outbox_events_aggregateId_seq_idx" ON "outbox_events"("aggregateId", "seq");
