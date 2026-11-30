// Build a Chrome Web Store release zip.
//
// 1. Run the normal Vite build (npm run build).
// 2. Strip dev-only `http://localhost/*` matches from dist/manifest.json
//    (host_permissions + the rb-bridge content script).
// 3. Zip dist/ into releases/rentbamboo-fb-extension-<version>.zip with
//    manifest.json at the zip root.
//
// Usage: npm run build:store

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(root, "dist");
const releasesDir = resolve(root, "releases");

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (result.status !== 0) {
    console.error(`Command failed (exit ${result.status}): ${cmd} ${args.join(" ")}`);
    process.exit(result.status ?? 1);
  }
}

// 1. Build (minified, no sourcemaps — the store package ships no readable
//    source; all trust decisions are server-side, so nothing sensitive exists
//    in the client anyway)
run("npm", ["run", "build"], { cwd: root, env: { ...process.env, STORE_BUILD: "1" } });

// 2. Strip dev-only localhost matches from the built manifest
const manifestPath = resolve(distDir, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

if (Array.isArray(manifest.host_permissions)) {
  manifest.host_permissions = manifest.host_permissions.filter(
    (host) => host !== "http://localhost/*",
  );
}

if (Array.isArray(manifest.content_scripts)) {
  for (const entry of manifest.content_scripts) {
    if (Array.isArray(entry.js) && entry.js.some((file) => file.includes("rb-bridge.js"))) {
      entry.matches = (entry.matches ?? []).filter((match) => match !== "http://localhost/*");
    }
  }
}

writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
console.log("Stripped http://localhost/* from dist/manifest.json");

// vite-plugin-web-extension leaves an empty `virtual:temp.js.mjs.map` in dist/;
// drop it so it doesn't ship in the store zip.
rmSync(resolve(distDir, "virtual:temp.js.mjs.map"), { force: true });

// 3. Zip dist/ into releases/
mkdirSync(releasesDir, { recursive: true });
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const zipPath = resolve(releasesDir, `rentbamboo-fb-extension-${pkg.version}.zip`);
if (existsSync(zipPath)) {
  rmSync(zipPath);
}
run("zip", ["-r", zipPath, "."], { cwd: distDir });

console.log(`\nStore zip: ${zipPath}`);
