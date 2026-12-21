# ARC Anti Rabies Clinic

Next.js app (UI + `/api`) and PostgreSQL. The previous Vite + Express stack is in the sibling repo `cms_backup`.

## Staff access and verification

An administrator supplies a temporary password when creating a staff login and updates it in Users & Roles before live access. Keep credentials out of source control. Use a dedicated local database with fictional records for regression tests. Apply migrations to the test database first because schema push alone omits SQL-only login controls. See HANDOFF.md for outstanding release checks.

## Stack

- Next.js 15 (React UI + `/api` route handlers)
- Prisma + PostgreSQL 16 (Docker)
- Auth: httpOnly cookie session (argon2)

## Run locally

```bash
docker compose up -d
cp .env.example .env
npm install
npx prisma migrate deploy
# Set SEED_ADMIN_PASSWORD to a unique random password of at least 16 characters first.
npm run seed:clinic
npm run dev
```

Open http://localhost:3000.

### Seed accounts

`npm run seed:clinic` creates an empty clinic with username `SUPERADMIN` and the password supplied in `SEED_ADMIN_PASSWORD` (at least 16 characters). Passwords are converted to uppercase before storage and login verification. Add real staff and stock before recording treatments. Signing in does not record attendance; employees use **Time In** / **Time Out**.

For sample records, run `npm run seed:demo` only on a disposable local database. Both database URLs must point to localhost. Demo accounts include `nurse@arc.local`, `po@arc.local`, and `secretary@arc.local`; other seeded employees use `{firstname}@arc.local`. The demo password is `DEMO@2026`. Both seed commands refuse to overwrite existing clinic data unless `--reset` is explicitly passed.

Set `POSTGRES_PASSWORD` in `.env` to a unique value and use the same URL-encoded password in both database URLs. Changing this variable does not change the password of an existing PostgreSQL volume; rotate that password separately before changing connection strings. Docker publishes the local database only on loopback.

A password reset signs out existing sessions. Hosted production sessions require HTTPS because their cookies are always Secure. Login throttling is always enabled and uses the shared `LoginThrottle` table: apply migrations before deploying the application or sign-in will fail closed. The account is locked for 15 minutes after 10 failed attempts; a successful login clears its account counter. Separate 15-minute counters limit all attempts to 30 per trusted source on Vercel and 1,000 globally. The global and account limits also apply when a trusted source address is unavailable. Monitor server logs for `Login rate limit exceeded` and configure an alert in your hosting provider. Schedule deletion of throttle records older than 15 minutes. Test migrations and sign-in on a separate database before a live deployment.

All state-changing API requests require an exact allowed `Origin` and the `X-ARC-Request: 1` header. Set `CLIENT_ORIGIN` to the application's exact public origin; the Vercel deployment URL is also accepted when `VERCEL_URL` is supplied by Vercel. API clients must supply both headers. Workspace maintenance runs through an authenticated POST before loading clinic data; GET requests do not perform billing repair or inventory catch-up.

## Vercel + Supabase preview deployment

Use a **new Supabase project for the client demo**. Keep test records separate from real patient records. The current local database is not copied during deployment.

1. In Supabase, copy the **transaction pooler** URI into `DATABASE_URL` (port 6543, with `pgbouncer=true` and SSL). Copy the **direct connection** URI into `DIRECT_URL`; if direct IPv6 is unavailable, use the session pooler on port 5432. Keep both URLs private.
2. For a new empty Supabase database, export `DATABASE_URL`, `DIRECT_URL`, and a unique `SEED_ADMIN_PASSWORD` of at least 16 characters in your local shell. Run `bash scripts/deploy-vercel.sh`. It applies migrations and creates an empty clinic with username `SUPERADMIN` and the supplied password. It refuses to reseed an existing clinic database. Do not run `seed:demo` on a hosted database.
3. Import the reviewed Git commit into Vercel as a Next.js project. In **Preview** environment variables, set `DATABASE_URL`, `DIRECT_URL`, `SESSION_SECRET` (a separate long random value), and `COOKIE_SECURE=true`. Set `CLIENT_ORIGIN` to the exact preview URL. Do not put `SEED_ADMIN_PASSWORD` in Vercel; it is only needed for one-time database initialization.
4. Deploy Preview. Sign in, test admission, payment, stock, treatment, and a report export with fictional data. Only promote to Production after clinic acceptance and a review of access, backups, and patient-data handling.

The build command is `prisma generate && next build`. Environment variable updates require a new Vercel deployment. Never commit `.env` or paste connection strings into source code.
## Structure

- `src/app/` — Next.js layout, page, `/api` catch-all
- `lib/` — Prisma, auth, clinic rules, API routers dispatched through Next
- `prisma/` — schema, migrations, seed
- `src/screens/` — clinic UI
- `docker-compose.yml` — PostgreSQL 16
- `../cms_backup` — Vite + Express snapshot

## Current system rules

- Registry `ARC{CODE}-YY-0001` issued in a DB transaction per branch per year
- One patient master record; Complete + new bite = Returning patient + new admission + new registry
- Ongoing / For RER continues the same registry
- Follow-up status depends on the recorded series and protocol. A late dose can still be recorded; ID PEP uses Day 28 for the incomplete-series threshold.
- The RER records whether Day 0 was given here, given at another facility, or not yet given. ID PEP requires D0/D3/D7, with D21/28 optional; IM includes D14 and D28. Booster and PrEP schedules use their applicable rules; PrEP is displayed as D21/28 and scheduled on Day 28. Future schedules remain anchored to actual Day 0.
- Walk-in payment can be collected before or after treatment. Do not create a local Day 0 vaccine charge or deduct local stock for a dose reported at another facility. Membership, billing classification and coverage are separate; verify exceptional cases with the clinic.
- Accepted referral issues a new receiving registry, linked to origin
- Guardian optional; minor may sign
- Cross-branch same-person match is a warning only
- Notifications are in-app only; follow-ups appear one day before, on the due date and when missed. Stock and referral events are also shown according to permissions. The visible app refreshes notifications every five minutes. No SMS integration is implemented.
- Vaccinator is an active Nurse employee of the servicing branch, not a separate name list
- Superadmin and Admin have all-page and all-branch access. Superadmin is a login only, with no linked employee or Time In. Admin is linked to an employee. There is no Owner or Cashier role
- Every employee has a login and uses Time In / Time Out in the app. Linked employee is required except for Superadmin. The clinic does not encode OJT or intern records
- Payroll uses attendance, schedules and applicable saved adjustments. Admin/Superadmin may record a missing shift from a verified manual log with a reason. An unresolved previous-day Time Out is flagged for review; partial registers exclude held employees. Approved overtime remains separate. Verify historical adjustments before issuing payroll.

## Persistence

After login, `GET /api/clinical` hydrates patients, encounters, doses, notes, payments, referrals, audit, inventory, ledger, received, movements, finance, refunds, employees, attendance, users, and branches.

Recording a vaccine or TT dose deducts stock in the API (PCEC 10 uses/vial, PVRV 5, IM = full vial, TT = 1 vial). Additional ID vaccine use can be recorded separately with a reason and linked to the dose. ERIG (serum) is recorded manually in Stock Out. A late-entered dose retains its actual clinical date, while its stock movement posts to the current inventory shift and identifies the late entry; reconcile the earlier paper shift log.
