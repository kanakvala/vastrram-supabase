# VastrRam CRM — Supabase (v358 full-logo link preview; centered flame PWA icon)

## v354 secure short public links

- New customer-facing invoice, bill-payment, advance-payment, and delivery-tracking links use compact URLs in the form `https://your-domain/#s=XXXXXXXXXXXX` (12 cryptographically random URL-safe characters, 72 bits of entropy).
- Short codes are opaque and are not derived from customer names, order IDs, or sequential values. They resolve through records stored in the existing `publicCustomerAccounts` collection; no new database table or migration is required.
- Existing long `#invoice=`, `#customerpay=`, and `#delivery=` links remain supported, so previously sent WhatsApp messages continue to work.
- Generate fresh links from the CRM after deploying v355. Previously sent messages are not rewritten automatically.

This repository contains the source files for the Supabase-backed VastrRam CRM. The `dist/` directory is generated during the Netlify build and is intentionally not included.

## v354 dashboard updates

- Restored a visible in/out notification glow on the matching live order card in Upcoming, Completed-overdue, and Ready to Ship / Shipped sections.
- Reduced excess left and bottom whitespace inside the desktop six-month sales chart without changing the overall dashboard section height.
- Repeated notification clicks restart the focus animation.

## Build and deploy

- Required Node.js version: 22 (configured in `netlify.toml`).
- Install dependencies with `npm install`.
- Build locally with `npm run build`.
- Connect this GitHub repository to Netlify. Netlify reads `netlify.toml`, builds the site, publishes `dist/`, and deploys the functions in `netlify/functions/`.

## Configuration and secrets

- The browser-safe Supabase URL and publishable key are configured in `assets/vastrram-supabase-config.js`. A publishable/anon key is intended for browser use and must be protected by correctly configured Row Level Security. Never put a Supabase secret/service-role key in this file.
- Configure private function secrets in Netlify environment variables, using `.env.supabase.example` as the variable reference. Do not commit real `.env` files or private keys.
- `GEMINI_API_KEY` is needed only for AI payment screenshot OCR. Telegram variables are needed for Telegram integrations.

## Database prerequisite

The SQL files in `supabase/migrations/` are follow-on migrations for the existing VastrRam Phase 1 Supabase schema. They are not a clean-database bootstrap. The existing Phase 1 `vastrram_documents` table, private helper functions/configuration, and RLS setup must already exist before applying these migrations. The ZIP does not contain that original Phase 1 schema. Do not run the follow-on migrations against an empty or unrelated database.

## Repository contents

- `assets/`, `index.html`, `offline.html`, `manifest.webmanifest`, `service-worker.js`, `_headers`: browser application and static assets.
- `netlify/functions/`: server-side endpoints and shared modules.
- `scripts/`, `package.json`, `netlify.toml`: build and deployment configuration.
- `supabase/`: supplied database migration and maintenance SQL.


## v357 PWA behavior

- The custom in-app full-screen VastrRam artwork/animation has been removed. Installed PWAs open directly into the normal VastrRam website loading and sign-in flow.
- The operating system may still show its native PWA launch screen; its icon/background are controlled by the browser and the web app manifest.
- The centered gold flame on the deep-navy background remains the favicon and installed-app icon, including the maskable icon. Link previews continue to use the matching flame artwork.
- The original VastrRam site header, login branding, customer-facing pages, faster WhatsApp sharing, and CRM functionality are unchanged.


## v358 link preview

- WhatsApp and other social link previews use the supplied full VastrRam by Monika gold wordmark artwork on its original deep-navy background.
- The preview image is served as a versioned 1200×630 JPEG and is referenced by both Open Graph and Twitter large-card metadata.
- The centered gold flame favicon and installed-app icon are unchanged. The custom PWA opening screen remains removed.
