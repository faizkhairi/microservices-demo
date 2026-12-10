-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN     "nextAttemptAt" TIMESTAMP(3),
ADD COLUMN     "traceContext" JSONB;

-- CreateIndex
CREATE INDEX "outbox_events_sentAt_failedAt_nextAttemptAt_createdAt_idx" ON "outbox_events"("sentAt", "failedAt", "nextAttemptAt", "createdAt");
