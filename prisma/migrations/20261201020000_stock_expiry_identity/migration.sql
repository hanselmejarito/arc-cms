ALTER TABLE "Dose" ADD COLUMN "stockLineId" TEXT;
ALTER TABLE "ReceivedRow" ADD COLUMN "stockLineId" TEXT;
ALTER TABLE "Movement" ADD COLUMN "stockLineId" TEXT;
CREATE INDEX "Dose_stockLineId_idx" ON "Dose" ("stockLineId");
CREATE INDEX "ReceivedRow_stockLineId_idx" ON "ReceivedRow" ("stockLineId");
CREATE INDEX "Movement_stockLineId_idx" ON "Movement" ("stockLineId");
