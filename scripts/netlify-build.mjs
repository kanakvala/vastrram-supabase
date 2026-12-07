import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const skipDirectories = new Set([
  ".git", ".github", ".netlify", "node_modules", "dist", "netlify", "scripts", "supabase", "docs",
  "telegram-notifications", "functions", "inspect", "releases", "test-support", "tests", "__tests__"
]);
const skipFiles = new Set([
  "netlify.toml", "package.json", "package-lock.json", ".gitignore",
  "README_TELEGRAM_SETUP.md", "README_NETLIFY_TELEGRAM.md", "UPLOAD_NOTES.txt", "FIRESTORE_RULES.txt", "STAGE1_CHANGELOG.md", "STAGE1_TEST_CHECKLIST.md", "STAGE2_CHANGELOG.md", "STAGE2_TEST_CHECKLIST.md", "STAGE2_UI_UX_SUMMARY.md", "FIRESTORE_RULES_STAGE2.txt", "VastrRam_v166_CHANGELOG.md", "VastrRam_v166_TEST_CHECKLIST.md", "VastrRam_v166_UI_UX_SUMMARY.md", "VastrRam_v166_FIRESTORE_RULES.txt", "VastrRam_v166_Payment_Entry_Fix.html", "VastrRam_v167_CHANGELOG.md", "VastrRam_v167_TEST_CHECKLIST.md", "VastrRam_v167_UI_UX_SUMMARY.md", "VastrRam_v167_FIRESTORE_RULES.txt", "VastrRam_v167_Multi_Payment_Entry.html", "VastrRam_index_Dashboard_Backup_Advance_Icon_Fix.html"
]);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

async function copyPublicTree(from, to, isRoot = false) {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const name = entry.name;
    if (isRoot && (skipDirectories.has(name) || skipFiles.has(name) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(name) || /^README(?:\..*)?$/i.test(name) || /^VastrRam_v\d+_(?:AUTOMATED_TEST_RESULTS|FULL_TEST_RESULTS)\.txt$/i.test(name) || /\.(?:md|py)$/i.test(name))) continue;
    if (name === ".env" || name.startsWith(".env.") || name.endsWith(".pem") || name.endsWith(".key")) continue;
    if (/service.?account.*\.json$/i.test(name) || /firebase-adminsdk.*\.json$/i.test(name)) continue;
    if (name.startsWith(".") && name !== ".well-known") continue;
    const source = path.join(from, name);
    const target = path.join(to, name);
    if (entry.isDirectory()) {
      if (skipDirectories.has(name)) continue;
      await mkdir(target, { recursive: true });
      await copyPublicTree(source, target, false);
    } else if (entry.isFile()) {
      await cp(source, target);
    }
  }
}

await copyPublicTree(root, dist, true);
console.log("Copied public VastrRam site files to dist. Netlify Functions and private environment files were excluded; the public Supabase config asset is included and bypasses PWA caching.");
