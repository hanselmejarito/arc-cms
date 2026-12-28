BEGIN;

ALTER TABLE "Encounter" ADD COLUMN "doctorDisplayName" TEXT;

-- The original doctor field, signature, and signing metadata remain intact.
WITH corrected AS (
  UPDATE "Encounter"
  SET "doctorDisplayName" = 'DR. JAYSON S. ABALOS'
  WHERE upper(btrim("doctor")) = 'JAYSON ABALOS'
    AND "doctorDisplayName" IS NULL
  RETURNING "id", "registry", "branch", "doctor"
)
INSERT INTO "AuditLog" (
  "id", "userName", "module", "action", "record", "oldValue", "newValue", "time", "branch", "device"
)
SELECT 'doctor-display-name-abalos-' || "id",
       'System (deployment migration)', 'RER', 'Doctor display name corrected (spelling)',
       "registry", "doctor", 'DR. JAYSON S. ABALOS',
       to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD'),
       "branch", 'Prisma migration'
FROM corrected;

COMMIT;
