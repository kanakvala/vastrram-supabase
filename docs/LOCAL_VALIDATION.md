# v330 local validation record

Validation performed on the source package before delivery:

- `node scripts/test-supabase-adapter.mjs` — passed.
- `node --check` on browser adapter, app bundle, service worker, Netlify Functions, shared Netlify modules and build/test scripts — passed.
- `npm run build` — passed; production `dist` contains the v330 app, v2 compatibility adapter and public Supabase config asset.
- Static checks confirmed the v329 public RPC names and old `__vfs_*` special-value markers are not present in active browser/Netlify source.

Limitations:

- The smoke test uses a simulated Supabase client and does not contact the user's project.
- The additive Phase 2 SQL has not yet been executed against the user's Supabase database.
- Supabase Auth login, actual RLS policies, Realtime, Netlify Functions, OCR, Telegram, invoice links and financial transactions still require live staging tests.
- The browser publishable key is a placeholder and must be filled before staging deploy.
