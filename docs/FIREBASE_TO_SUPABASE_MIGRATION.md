# VastrRam — migration runbook for the existing Phase 1 Supabase project

## Status

- Original v328 Firebase website remains live.
- Supabase Phase 1 schema is already installed.
- Supabase Auth admin UUID is configured in `private.vastrram_config`.
- The user has imported 346 documents using five insert-only SQL batches and verified 11 collection groups.
- This v331 package fixes filtered payment-history queries in the browser compatibility adapter while retaining the v330 application bundle.
- The separate Supabase staging website is not yet deployed.

## Exact Phase 1 schema contract

- `private.vastrram_config(singleton, admin_user_id, ...)`
- `private.vastrram_is_admin()`
- `private.vastrram_valid_document_path(text)`
- `private.vastrram_deep_merge(jsonb,jsonb)`
- `private.vastrram_resolve_special_values(jsonb)`
- `public.vastrram_documents(path, collection_path, doc_id, data, version, created_at, updated_at)`
- `public.vastrram_public_read_document(text)`
- `public.vastrram_public_list_invoices(text)`
- Existing `public.vastrram_commit_documents(jsonb,jsonb)` from Phase 1

The v331 browser adapter uses the two existing public read functions and adds a three-argument `vastrram_commit_documents` overload for the transaction API used by the existing application.

## Apply the compatibility SQL

Run only `supabase/migrations/202612070002_align_compat_adapter_to_phase1.sql` in SQL Editor. It will abort before making changes if the expected Phase 1 table, private helpers, admin UUID or RLS status are missing.

It creates an additive RPC overload. It does not change customer/order/payment data. The old two-argument RPC is not dropped or replaced.

## Configure publishable browser key

In `assets/vastrram-supabase-config.js`, enter the Supabase publishable key or legacy anon key. Keep the project's private secret/service-role key only in Netlify Function environment variables.

## Local validation

```bash
node scripts/test-supabase-adapter.mjs
npm run build
```

The adapter test runs against mocks; it is not a live database test.

## Staging deploy

Deploy to a separate Netlify staging site and set server-only variables (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `VASTRRAM_ADMIN_UID` and the integration secrets actually used). Configure Auth redirect URLs for the staging host. Keep Firebase production untouched.

## End-to-end validation

Follow the 11 test groups in `README_SUPABASE_MIGRATION.md`. Use disposable customer/order/payment records. Pay special attention to atomicity, transaction conflict detection, advance ledger returns/reversals, exact order balances, UTR validation, invoice links and notification idempotency.

## Refresh/cutover

The 7 December backup is a point-in-time snapshot. Reconcile later Firebase changes from a new full backup before production cutover. Telegram subscriber and scheduled-worker state are omitted by the in-app backup and need a separate reconnect/rebaseline step. Firebase stays live until the staging system is verified and final cutover is explicitly approved.
