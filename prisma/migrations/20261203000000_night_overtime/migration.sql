ALTER TABLE "OvertimeRequest" ADD COLUMN "shift" TEXT NOT NULL DEFAULT 'morning';
ALTER TABLE "OvertimeRequest" ADD COLUMN "attendanceId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "OvertimeRequest" ADD COLUMN "dutyBranch" TEXT NOT NULL DEFAULT '';
ALTER TABLE "OvertimeRequest" ADD COLUMN "clockOutAtRequest" TEXT NOT NULL DEFAULT '';
ALTER TABLE "OvertimeRequest" ADD COLUMN "scheduledEndAtRequest" TEXT NOT NULL DEFAULT '';
DROP INDEX "OvertimeRequest_employeeId_date_key";
CREATE UNIQUE INDEX "OvertimeRequest_employeeId_date_shift_key" ON "OvertimeRequest"("employeeId", "date", "shift");
