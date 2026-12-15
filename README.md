# VastrRam CRM — Supabase (v356 centered flame PWA icon and full-screen branded launch)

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


## v355 branding restoration and PWA launch

- Restores the previous VastrRam site logo, stylesheet, light-theme appearance, offline page, favicon and installed-app icon set.
- Removes the full-screen splash from normal website/browser loading; the previous sign-in/loading flow is retained.
- Adds a separate animated full-screen launch layer only when the site is opened as an installed PWA. It uses the supplied gold VastrRam by Monika lockup artwork and fades away when the app shell is ready (with a short failsafe).
- Link previews use a 1200×630 image matching the centered gold flame favicon on the same deep-navy background.
- Retains v354's faster WhatsApp sharing, cached secure short-link reuse, stale-data checks and amount-specific advance links.
- Customer-facing order tracking and the WhatsApp preparation screen use the original VastrRam site branding.


## v356 PWA icon and launch-screen refinement

- The installed-app icon, Android maskable icon, Apple touch icon, favicon, and link-preview artwork now use the supplied centered gold flame on the deep-navy background.
- The PWA launch screen now fills the viewport with the supplied full VastrRam by Monika artwork and its original navy texture; portrait, landscape, and tablet layouts use aspect-matched artwork. A restrained fade-and-zoom entrance animates the complete artwork.
- The ordinary website header logo, login branding, and original browser loading flow are unchanged. The full-screen animation is displayed only in installed-PWA standalone mode.
- Native Android/iOS launch splash remains operating-system controlled; the animated full artwork is the first in-app PWA screen after the native splash.
- The link-preview image matches the same centered flame icon.
