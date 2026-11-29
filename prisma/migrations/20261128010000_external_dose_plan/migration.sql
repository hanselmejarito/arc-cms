CREATE TABLE "ExternalDosePlan" (
  "encounterId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "date" TEXT NOT NULL,
  "facility" TEXT NOT NULL,
  "remarks" TEXT NOT NULL DEFAULT '',
  "recordedBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExternalDosePlan_pkey" PRIMARY KEY ("encounterId", "day"),
  CONSTRAINT "ExternalDosePlan_encounterId_fkey" FOREIGN KEY ("encounterId") REFERENCES "Encounter"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
