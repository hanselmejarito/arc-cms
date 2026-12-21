# ARC-CMS handoff

## Current local checkpoint after 90345a1

The local changes below take precedence over the December 10 notes. No push or deployment yet. No new migration required. Keep the demo and production separate.

### What changed

- Branch-specific staff now have scoped patient access with temporary duty enabled or disabled. In Admissions → New admission → Returning patient → Find at another branch, enter the registered name and birthday. Confirm the limited match before saving. A completed case can lead to a new registry on the same profile. An ongoing case at another branch requires referral. Admin and Superadmin retain all-branch access.
- Clinical and operations queries filter by branch in PostgreSQL while preserving admission history and accepted referral links for reporting. Identity matching first narrows candidates by birthday.
- Both patient creation paths recheck identity under the transaction lock. New attendance rows use unique IDs like manual entries. Conditional writes prevent duplicate punches and audit events. If a stock debit loses a concurrent update, the transaction locks the row and retries the stock calculation once.
- The referral duplicate test resolves dependencies relative to the loaded module.

### Local verification

- TypeScript passed. Isolated API tests covered cross-branch matching, completed and ongoing visits, duplicate prevention and referral acceptance with both duty settings. The six clinical datasets matched before and after query changes for Guimba and Laur.
- Two concurrent runs with fictional nurses covered all 13 branches. The second recorded 13 Time Ins and 13 Time Outs with one audit event each, 19 distinct registries, one profile for simultaneous duplicate submissions, one paid bill and one accepted transfer. Five two-site doses consumed two five-use vials. The sixth request was rejected without another movement.
- Local-only harnesses in ignored tmp include qa-scope.ts, qa-perf.ts and qa-race3.ts / qa-race4.ts. Synthetic records remain in separate local schemas. Check the target and isolation before reuse. The LoginThrottle table comes from SQL migration 20261201000000_login_throttle and is absent from schema-only setup.

### Local verification after e0d202c

- Optimized build and type checks passed. Build lint was skipped. 43 standalone CJS checks passed after repairing test imports. Request security, login throttle and the isolated referral refund batch passed.
- Browser smoke checks covered admin screens, Payroll sidebar reload, phone and tablet navigation, nurse access restrictions, cross-branch matching and Defaulters follow-up persistence. Full referral, signature and refund journeys still need browser verification.
- Fixed current-duty lookup using Manila date. Browser verification with an unclosed Laur shift yesterday and Guimba duty today confirmed Guimba vaccinator selection, Day 0 with signature pending, two vaccine uses, Day 3 next and cash payment persistence on a fictional Category III case.
- PrEP recorded billing tests cover no charge before local Day 0, one pending Walk-in charge after Day 0, repeated synchronization, membership preservation and Day 7. Historical PrEP with non-Walk-in billing and recorded doses now requires review before automatic billing reclassification.
- Keep staff onboarding credentials temporary. Admin owns rotation. Existing logins unchanged. Sessions expire after 12 hours or 7 days with Remember enabled.
- Hold release pending review. Cloudflare domain registration confirmed by user screenshots. OVH provisioning remains unconfirmed. Verify TLS, migrations, offsite backups and recovery before live use.

## Earlier snapshot from 10 December 2026

## Working with Hansel

- Communicate clearly in Tagalog or Taglish. When he asks for a change, inspect the relevant existing workflow, implement it and run checks appropriate to the change.
- Pay attention to screenshots and preserve the existing UI/print layout unless he requests a redesign. Consider related screens and print versions where applicable.
- Explain whether a change affects the database, existing records, or requires a migration/deployment. Do not claim an action succeeded without evidence.
- Never include passwords, connection URLs, tokens, or backup contents in chat, Git commits, logs or screenshots. Do not run seed/reset or delete data without explicit authorization and a verified target. Ask for confirmation of the target if local vs hosted is unclear.
- Follow the current user request when choosing whether to push/deploy. Vercel builds on push; a separate local build is not always needed. Check Vercel status. Database migrations are separate from Git push and Vercel deployment.

## Project and deployment

- Next.js 15 / React, Prisma and PostgreSQL, cookie sessions and Argon2. UI is in `src/screens`; API handlers are in `lib/routes`; schema/migrations are in `prisma`; domain/report helpers are in `lib` and `src`.
- Workspace: `C:\Users\hansel\Documents\ChatGPT\ARC-CMS`. Local app normally uses `npm run dev` on port 3000; PostgreSQL runs in Docker. Check connection host before any DB operation.
- Demo URL: https://arc-cms-demo.vercel.app/ ; GitHub remote is configured in the repository. Last push reported successful: commit `a9fa946` on `main` (outage attendance and payroll review). Vercel readiness and live behavior after that push have not been verified in this update.
- Production/demo has a separate Supabase database. The user reported 46 Prisma migrations successfully applied, including `20261203110000_notifications`, on 3 December 2026; confirm the target and current migration status before any future deployment. Local and production credentials are separate; never paste them into chat.
- A production/demo cleanup was explicitly authorized and completed on 30 November: patient, admission, dose, payment and stock test records were cleared; 12 branches, 3 employees, 7 attendance records, one Superadmin and four related accounts were retained. These counts are a historical snapshot, not a claim about current data.
- A verified pre-cleanup demo backup is at `tmp/arc-demo-backup-20261130-003717.dump`. It contains sensitive historical data: keep it private, never commit or upload it without permission. `tmp/` also contains local backups, generated artifacts and one-off scripts; stage only reviewed paths. The tracked `tsconfig.tsbuildinfo` may have local generated changes.
- README was refreshed on 10 December; check current code and live configuration before relying on any operational guidance. Do not execute seed commands against an existing database.

## Changes after the previous handoff

- Login throttling is fail-closed: 10 failed account attempts trigger a 15-minute lock, with separate global and Vercel source counters. Verify migration and hosted configuration before deployment.
- Additional vaccine use for a recorded local ID dose is tracked separately with reason, batch, sites and vaccinator; it appears in stock history and patient Treatments. It does not create another scheduled dose or charge.
- Referral notifications are created when sent and accepted for eligible users; follow-up notifications begin one day before the due date. Visible-app polling is five minutes; there is no SMS integration. Confirm provider and patient-consent requirements before adding SMS.
- Backdated admission requires actual admission time. Admin/Superadmin can enter missing attendance shifts from verified paper records with a reason. An unresolved previous-day Time Out is flagged without inventing an exit time. Payroll review is per employee; partial registers exclude held employees.
- A late-entered vaccine dose retains its actual treatment date; its inventory movement posts to the current inventory shift and notes the earlier administration. Closed historical ledgers are not rewritten; reconcile against the paper shift log.
- Automatic meal break uses time present between 12:00 and 1:00 PM where the policy applies. The system cannot infer that someone worked through lunch. Automatic entries no longer show the normal correction button; agree and implement an exception workflow if needed.
- Local verification used isolated databases and code checks for several outage, attendance, payroll and late-dose scenarios. The entire hosted end-to-end workflow and current Vercel status have not been verified in this handoff.
- A later live test-data cleanup was reported committed with a private pre-cleanup backup; its output still showed attendance and audit records. A subsequent live attendance/audit cleanup was discussed, but completion was not reported. Do not assume it occurred.
- `tmp/` now ignores new files in Git, but previously tracked files remain tracked. Backups may contain sensitive records. `.gitignore`, README, test-related files and documents may have uncommitted local changes; inspect before staging.

## Clinical workflow agreed with client

- ID PEP: required series is complete after Day 0, Day 3 and Day 7. Day 21/28 is optional if given; the scheduled reference is Day 28 from Day 0. ID does not normally include Day 14; IM has Day 14. Historical records must not be erased.
- Dose schedule is anchored to actual Day 0. Early/late subsequent doses do not shift the scheduled dates. Day 0 cannot be corrected once Day 3 is recorded. For ID PEP, if required doses are incomplete, the Incomplete flag starts only after Day 28 from Day 0; a patient returning can continue and eventually become Complete.
- Four-site ID booster is Day 0 only and marks the series complete, with both L and R selected. Standard booster workflow may have Day 0 and Day 3. Follow existing clinical rules and tests; do not infer medical eligibility.
- The printed patient card and RER registry have client-specific requirements: printed date for a recorded dose is its scheduled date; the time is its actual recorded time. Actual administration dates remain in treatment records. Preserve the original printed layout, including unmarked rows for unrecorded doses, and do not invent clinical data.
- Day 0 in RER can be given locally, recorded as already given at another facility, or not yet given. External doses are patient-reported with date and facility/location, and must not consume local stock or create a local vaccine charge. Later external doses are recorded through Treatment & Vaccination. Future dates represent planned doses, not completed administrations. Do not label an external patient-reported dose as locally administered.
- TT and ERIG can be given on later visits. TT stock is deducted when recorded as given; ERIG usage is manually recorded in Stock Out. Date-only corrections must not duplicate stock deductions. Dose site corrections adjust only the difference in uses against the original batch; missing/unusable batches need review.
- Accepted cross-branch referral continues the same treatment; origin branch can see progress read-only. Keep administration/stock branch and recorded signature provenance intact. For AB & RR, referred cases count at the originating branch to avoid duplication.

## Billing and payroll cautions

- **Unresolved PhilHealth booster policy:** the current system treats booster billing as Walk-in. This was intentionally left as current behavior pending confirmation with the clinic/PhilHealth. Official guidance mentions repeat exposure, so do not assert all boosters are excluded. Patient PhilHealth membership is not the same thing as admission billing or an approved claim. Do not silently change existing paid/zero-value bills or assume coverage.
- Before the cleanup, two local test booster records had stale `PhilHealth · Not billed` ARV entries. Automatic approval review rejected changing those existing financial records without explicit user authorization. Those records were subsequently removed during authorized test-data cleanup. Do not infer that production historical billing was individually repaired.
- Local cash doses and separately recorded TT/ERIG can produce pending charges. A follow-up transaction containing pending services must show all of them in the collect form, apply an eligible discount once per line/transaction, and prevent duplicate service collection. Preserve paid transactions and use review when ambiguous. The user discussed a possible alternative where TT/ERIG would not automatically create separate pending bills, but this was not approved as a final workflow change; confirm before implementing it.
- Employee payslips are split by duty branch. Per-cutoff benefits and deductions belong to the employee's home branch once, not once per branch. Home branch payslip appears first.

## Reports and UI

- Admission registry has treatment type and status filters. Patient demographics counts distinct patients in originating admissions for the selected branch/period, using age at the first qualifying admission in that period. Distinguish patient count from admission or transaction count.
- Stock transaction history defaults to all items in the selected branch, with item filtering. Vials and multi-dose injection uses are separate; `0` vials does not imply zero injection uses.
- The client wants existing labels/design preserved where possible, including `Day 21/28`; scheduled reference remains Day 28.
- Login accepts username/email case-insensitively. Passwords are converted to uppercase before hashing and verification; never expose password values. Patient searchable dropdowns should float above surrounding form content and display only the information appropriate for that screen.

## Verification and open work

- The last deployment passed an isolated Next.js production build and local tests, including clinical/billing/referral tests using synthetic records rolled back afterward. Some older fixtures were updated to reflect the agreed workflows. Re-run relevant checks for subsequent changes.
- Demo was online (HTTP 200) and Vercel reported success after the last push. A future deployment or dataset may differ.
- The user reported that the nurse and admin completed UAT, but had not yet discussed results or formal acceptance with the client. Confirm acceptance and training arrangements with the client; do not treat tester completion as signed client approval.
