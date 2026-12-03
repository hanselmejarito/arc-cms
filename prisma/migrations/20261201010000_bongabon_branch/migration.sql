INSERT INTO "Branch" ("name", "code", "address", "contact", "hours", "accreditation", "night", "main", "morning", "status")
VALUES ('Bongabon', 'BON', 'Aurora Road, Sinipit, Bongabon, Nueva Ecija', '0995 515 6702', '8AM–5PM', 'Not accredited', false, false, true, 'Active')
ON CONFLICT ("name") DO NOTHING;

INSERT INTO "BranchSchedule" ("id", "branchName", "effectiveFrom", "morningStart", "morningEnd", "nurseStart", "nurseEnd", "nightEnabled", "nightStart", "nightEnd")
SELECT 'branch-schedule-bongabon-default', 'Bongabon', '0001-01-01', '08:00', '17:00', '08:00', '17:00', false, NULL, NULL
WHERE EXISTS (SELECT 1 FROM "Branch" WHERE "name" = 'Bongabon' AND "code" = 'BON')
ON CONFLICT ("branchName", "effectiveFrom") DO NOTHING;
