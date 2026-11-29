-- Prevent identifiers that differ only by case from becoming separate accounts.
CREATE UNIQUE INDEX "User_email_case_insensitive_key" ON "User" (LOWER("email"));
