CREATE TABLE "LoginThrottle" (
  "key" TEXT PRIMARY KEY,
  "attempts" INTEGER NOT NULL,
  "windowStart" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "LoginThrottle_windowStart_idx" ON "LoginThrottle" ("windowStart");
