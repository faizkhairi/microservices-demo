-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN "failedAt" TIMESTAMP(3);
