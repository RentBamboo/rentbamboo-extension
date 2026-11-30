// Publish the current version's store zip as a GitHub Release.
//
//   npm run build:store   (one-time per version)
//   npm run release
//
// Creates the `v<version>` release on first run; subsequent runs replace the
// zip asset. The stable public download URL is:
//   https://github.com/RentBamboo/rentbamboo-fb-extension/releases/latest/download/rentbamboo-fb-extension.zip
//
// This keeps extension updates off the website deploy entirely.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(new URL("..", import.meta.url).pathname);
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const versionedZip = resolve(root, `releases/rentbamboo-fb-extension-${pkg.version}.zip`);
// Stable asset name so /releases/latest/download/rentbamboo-fb-extension.zip
// always resolves regardless of version.
const stableZip = resolve(root, "releases/rentbamboo-fb-extension.zip");
const tag = `v${pkg.version}`;

if (!existsSync(versionedZip)) {
  console.error(`Missing ${versionedZip} — run "npm run build:store" first.`);
  process.exit(1);
}
copyFileSync(versionedZip, stableZip);

const run = (args) => {
  const r = spawnSync("gh", args, { stdio: "inherit", cwd: root });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

const tagExists = spawnSync("gh", ["release", "view", tag], { stdio: "ignore" }).status === 0;

if (tagExists) {
  console.log(`Release ${tag} exists — replacing the zip assets.`);
  run(["release", "upload", tag, versionedZip, stableZip, "--clobber"]);
} else {
  console.log(`Creating release ${tag} with the store zip.`);
  run(["release", "create", tag, versionedZip, stableZip, "--title", tag, "--generate-notes"]);
}

console.log(
  `\nDownload: https://github.com/RentBamboo/rentbamboo-fb-extension/releases/latest/download/rentbamboo-fb-extension.zip`,
);
