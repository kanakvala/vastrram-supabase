# v331 staging validation — payment-history query fix

## Source and scope

- Input package: `VastrRam_v331_Supabase_Configured_Staging.zip`.
- The package's internal application bundle is `assets/vastrram-app.v330.js`; this targeted release retains that app bundle and advances the browser compatibility adapter to v3.
- No database migration, SQL statement, payment record, allocation, customer or order data was modified.
- Production Firebase remains separate and untouched.

## Root cause corrected

The browser adapter's query matcher and field sorter passed the `DocumentSnapshot.data` method itself to the field accessor instead of invoking `data()`. Consequently, filters such as `where('orderId', '==', id)`, `where('customerId', '==', id)` and `where('paymentId', '==', id)` could not read their document fields and returned empty results. `orderBy()` on document fields had the same method-versus-data-object problem.

The v331 browser adapter invokes `data()` for both filter matching and field sorting. The adapter asset URL is now `assets/vastrram-supabase-compat.v3.js`; the service-worker cache name is bumped to `vastrram-static-v331` so an already installed v330 client updates to the corrected adapter.

## Checks performed

- `node scripts/test-supabase-adapter.mjs` — passed.
- `npm run build` — passed; generated `dist` contains the updated adapter and service worker.
- `node --check assets/vastrram-supabase-compat.v3.js` — passed.
- `node --check assets/vastrram-app.v330.js` — passed.
- `node --check service-worker.js` — passed.
- `node --check scripts/test-supabase-adapter.mjs` — passed.
- Regression coverage passes for payment allocations filtered by `orderId`, receipts filtered by `orderId`, customer receipts and allocations filtered by `customerId`, allocations filtered by `paymentId`, and `orderBy('amount', 'desc')`.

## Staging verification still required

The automated adapter test uses a simulated Supabase client. It does not connect to the user's live Supabase project and does not verify Netlify deployment, real authentication, RLS, Realtime or actual phone/browser cache update behaviour. After deploying this package to the separate staging site, reopen order `O-SVMNZN`, the customer's payment popup and order details. The existing ₹400 receipt should appear in all three histories without being re-entered.

Keep Firebase production live and unchanged until the complete staging test matrix passes and final cutover is explicitly approved.
