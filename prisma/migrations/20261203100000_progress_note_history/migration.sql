ALTER TABLE "ProgressNote" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "voidedAt" TIMESTAMP(3), ADD COLUMN "voidReason" TEXT, ADD COLUMN "voidedBy" TEXT;
CREATE TABLE "ProgressNoteRevision" ("id" TEXT NOT NULL, "noteId" TEXT NOT NULL, "action" TEXT NOT NULL, "reason" TEXT NOT NULL, "snapshot" JSONB NOT NULL, "actorId" TEXT NOT NULL, "actorName" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "ProgressNoteRevision_pkey" PRIMARY KEY ("id"));
CREATE INDEX "ProgressNoteRevision_noteId_createdAt_idx" ON "ProgressNoteRevision"("noteId", "createdAt");
ALTER TABLE "ProgressNoteRevision" ADD CONSTRAINT "ProgressNoteRevision_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "ProgressNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
