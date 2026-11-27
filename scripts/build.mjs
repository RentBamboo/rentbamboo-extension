import { build, context } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const outdir = join(root, "dist");
const watch = process.argv.includes("--watch");

rmSync(outdir, { recursive: true, force: true });

const common = {
  bundle: true,
  sourcemap: true,
  target: ["chrome114"],
  platform: "browser",
  logLevel: "info",
  define: { "process.env.NODE_ENV": '"production"' },
};

const configs = [
  { ...common, entryPoints: [join(root, "src/background/service-worker.ts")], outfile: join(outdir, "background.js") },
  { ...common, entryPoints: [join(root, "src/content/main/driver.ts")], outfile: join(outdir, "content-main.js") },
  { ...common, entryPoints: [join(root, "src/content/isolated-bridge.ts")], outfile: join(outdir, "content-bridge.js") },
  { ...common, entryPoints: [join(root, "src/content/rb-bridge.ts")], outfile: join(outdir, "rb-bridge.js") },
  { ...common, entryPoints: [join(root, "src/popup/index.tsx")], outfile: join(outdir, "popup.js") },
];

// Static assets copied verbatim.
const statics = [
  [join(root, "manifest.json"), join(outdir, "manifest.json")],
  [join(root, "src/popup/index.html"), join(outdir, "popup.html")],
  [join(root, "assets/icons/icon16.png"), join(outdir, "icon16.png")],
  [join(root, "assets/icons/icon48.png"), join(outdir, "icon48.png")],
  [join(root, "assets/icons/icon128.png"), join(outdir, "icon128.png")],
];

if (watch) {
  const ctx = await context(configs[0]);
  for (const cfg of configs.slice(1)) {
    const c = await context(cfg);
    await c.watch();
    await c.dispose(); // keep it simple: only first watches persistently
  }
  await ctx.watch();
  console.log("[build] watching…");
} else {
  await Promise.all(configs.map((c) => build(c)));
  for (const [from, to] of statics) {
    try {
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to);
    } catch (e) {
      console.warn(`[build] skipped static ${from}: ${e.message}`);
    }
  }
  console.log("[build] done");
}
