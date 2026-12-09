-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "sourceEventId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "notifications_sourceEventId_key" ON "notifications"("sourceEventId");

