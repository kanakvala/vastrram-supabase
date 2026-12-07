# VastrRam v331 — Supabase staging payment-history query fix

This package is a **staging build**, based on the v328 production source and the earlier v329 Supabase adaptation. It is aligned to the Supabase database the user has already created and populated through the separate Phase 1 migration and five import batches.

## Current project state this package targets

- Supabase project URL: `https://euwaeyxmwnjkyfinrqxy.supabase.co`
- Supabase Auth administrator UUID: `69764afd-1447-4b57-b0fd-f5e552281f5d`
- Existing data table: `public.vastrram_documents`
- Existing admin configuration: `private.vastrram_config`
- Existing admin function: `private.vastrram_is_admin()`
- Existing public read RPCs: `public.vastrram_public_read_document(text)` and `public.vastrram_public_list_invoices(text)`
- Existing import verified by the user: 346 documents across 11 top-level collection groups
- Firebase remains the live production website; the Supabase build is a separate staging deployment and is not a production cutover.

The public browser configuration is populated for the Supabase staging project with its project URL, browser publishable key and administrator UUID. The private secret/service-role key is not included in the browser package.

## Critical compatibility correction

The first v329 frontend expected `public.vastrram_get_public_document`, `public.vastrram_get_public_collection`, and a different `vastrram_commit_documents` overload. The database actually installed in the project uses `private.vastrram_config`, `public.vastrram_public_read_document`, `public.vastrram_public_list_invoices`, and the Phase 1 two-argument commit function.

v330 corrected this safely:

1. Public document reads call `vastrram_public_read_document(p_path)` and wrap its JSON body as a document snapshot.
2. Public invoice listing calls `vastrram_public_list_invoices(p_token)` and reconstructs original Firestore-style invoice paths from the returned `{id,data}` rows.
3. Browser and Netlify writes call a new three-argument `vastrram_commit_documents(p_ops,p_read_versions,p_query_guards)` overload.
4. The new overload checks the configured admin identity or a trusted service-role request, preserves transaction point-read and query-membership/version guards, supports create/set/update/delete, and uses the private Phase 1 merge/timestamp helpers.
5. Timestamp and delete markers now match the markers implemented by the installed Phase 1 SQL. Imported `__vastrramBackupType: "timestamp"` values decode to the Firestore-compatible Timestamp type.

The Phase 1 two-argument commit RPC and all imported records are left untouched. The new SQL is additive; it does not recreate tables, drop policies, truncate data or rerun the import.

## Do not run the original v329 initial migration

The original v329 initial schema migration is deliberately **not included** in this package. Your project already has a Phase 1 schema and 346 imported records. Do not rerun a generic initial schema migration or import batches again.

## Phase 2 database step

Before deploying this staging build, run only:

`supabase/migrations/202612070002_align_compat_adapter_to_phase1.sql`

The SQL performs a preflight check for the Phase 1 table, private admin functions, configured admin UUID and RLS. It then adds the three-argument commit RPC overload. It does not update or delete any imported customer, order or payment documents.

The SQL ends with a read-only verification query. Expected: a three-argument `vastrram_commit_documents` function and `table_rls_enabled = true`.

## Browser configuration

Open `assets/vastrram-supabase-config.js` and replace only:

`YOUR_SUPABASE_PUBLISHABLE_OR_ANON_KEY`

with the project's **publishable key** (or legacy anon key) from Supabase Dashboard → Connect / API Keys.

The following are already populated:

- `url`: the VastrRam Supabase project URL
- `adminUserId`: the Supabase Auth admin UUID

Never put a Supabase secret/service-role key in this public file, browser JavaScript, GitHub or `dist`.

## Local checks already included

From the project directory, run:

```bash
node scripts/test-supabase-adapter.mjs
npm run build
```

The smoke test uses a simulated Supabase client; it does not write to the live Supabase project. A successful local build is not proof of live authentication, RLS, realtime or payment behaviour.

## Netlify staging requirements

Deploy this package to a **separate staging site**, not the live Firebase site. Configure these Netlify Function environment variables privately:

- `SUPABASE_URL=https://euwaeyxmwnjkyfinrqxy.supabase.co`
- `SUPABASE_SECRET_KEY` = the project's private secret key (or legacy service_role key)
- `VASTRRAM_ADMIN_UID=69764afd-1447-4b57-b0fd-f5e552281f5d`
- Existing integration secrets as applicable: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `GEMINI_MODEL`, and `VASTRRAM_PAYMENT_OCR_MONTHLY_LIMIT`
- `VASTRRAM_APP_URL` = the staging URL during staging tests

Do not send the private secret key in chat or commit it to GitHub.

Set Supabase Authentication URL Configuration for the staging domain before testing email/password login. Keep public sign-up disabled; create only the administrator through Supabase Auth.

## Required staging test sequence

Use disposable test data and verify each operation in both the CRM UI and the Supabase table. Do not use the existing customers or live financial records for destructive tests.

1. Admin login, session refresh, sign-out and rejection of a non-admin account.
2. Dashboard metrics and the Ready to ship, Upcoming and Overdue sections.
3. Customer create, edit, search, history and delete confirmation.
4. Order create/edit, GST, shipping, completion and delivery states.
5. Cash receipts, UPI receipts, allowed/missing UTR cases and duplicate UTR rejection.
6. Bill allocation, advance credit, advance application, return-to-advance, receipt edit, void-without-advance and void-with-advance.
7. Payment history, payment cards and audit events.
8. Public customer account page, invoice list, individual invoice and public payment-status link in a signed-out browser.
9. OCR extraction and quota accounting through Netlify Functions.
10. Telegram connect/test message, webhook, scheduled notifications and idempotency.
11. Full backup, customer-specific backup/restore, CSV exports and PWA update/offline behaviour.

The migration must not be considered complete until these pass, including payment/advance balance reconciliation and public-link access tests.

## Data freshness and cutover

The imported JSON backup is dated 7 December 2026. Firebase remains live, so any later changes are not automatically present in Supabase. Before final cutover, take a fresh full Firebase JSON backup, compare it to the imported snapshot, and reconcile changes without overwriting newer Supabase staging test records. Do this only after staging tests and with a fresh backup stored privately.

The standard VastrRam full JSON backup does not contain Telegram subscriber and worker-state subcollections. Reconnect Telegram recipients and rebuild its scheduled state at cutover using the documented post-import reset/rebaseline procedure. Do not enable the scheduled Telegram worker on staging until its private environment variables and webhook are configured.

## Production safety rule

Keep Firebase live and untouched until the separate Supabase staging site has passed the complete test matrix. Do not delete Firebase, change the live domain, or remove Firebase secrets before explicit final cutover approval.


## v331 payment-history query fix

The browser adapter previously passed the `data` method itself into its field matcher and field sorter instead of calling `data()`. Every client-side `where(...)` field filter therefore evaluated to an undefined field, so payment history queries by `orderId`, `customerId` and `paymentId` returned empty results even though the JSONB records were present. v331 corrects both filter matching and `orderBy` field access. The browser adapter URL is now `assets/vastrram-supabase-compat.v3.js`, and the service-worker cache is bumped to `vastrram-static-v331` so browsers fetch the corrected script instead of retaining the v2 cached asset. Regression tests cover order allocation lookup, receipt lookup by order, customer receipt/allocation filters, paymentId lookup and amount ordering.

The main application bundle remains `vastrram-app.v330.js`; only the compatibility adapter and PWA shell version were advanced for this targeted fix. No SQL migration or payment-data rewrite is required.
