CREATE TABLE "AppNotification" ("id" TEXT NOT NULL, "userId" TEXT NOT NULL, "branch" TEXT NOT NULL, "category" TEXT NOT NULL, "title" TEXT NOT NULL, "detail" TEXT NOT NULL, "target" TEXT NOT NULL, "focus" TEXT NOT NULL DEFAULT '', "readAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AppNotification_pkey" PRIMARY KEY ("id"));
CREATE INDEX "AppNotification_userId_branch_createdAt_idx" ON "AppNotification"("userId", "branch", "createdAt");
CREATE INDEX "AppNotification_userId_readAt_idx" ON "AppNotification"("userId", "readAt");
CREATE TABLE "NotificationSignal" ("id" TEXT NOT NULL, "userId" TEXT NOT NULL, "key" TEXT NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true, CONSTRAINT "NotificationSignal_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "NotificationSignal_userId_key_key" ON "NotificationSignal"("userId", "key");
