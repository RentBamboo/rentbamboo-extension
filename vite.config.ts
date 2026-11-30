import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import webExtension, { readJsonFile } from "vite-plugin-web-extension";
import pkg from "./package.json";

/**
 * Vite config for the MV3 extension.
 *
 * The webExtension plugin drives the manifest: every entry the manifest
 * references (popup HTML, background service worker, content scripts —
 * including the MAIN-world one) is bundled from its TS source and emitted
 * into dist/ with a rewritten manifest; icon assets are copied from
 * public/. `vite` runs the HMR dev server; `vite build` produces the
 * loadable unpacked extension in dist/.
 */

export default defineConfig({
  plugins: [
    react(),
    webExtension({
      manifest: () => {
        const base = readJsonFile("manifest.json");
        return {
          ...base,
          name: base.name ?? "RentBamboo — Facebook Marketplace",
          version: pkg.version,
        };
      },
      browser: process.env.TARGET_BROWSER,
      disableAutoLaunch: true,
    }),
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Dev builds keep readable source + sourcemaps for debugging; the store
    // build (STORE_BUILD=1, set by scripts/build-store.mjs) minifies and
    // ships NO sourcemaps — the shipped package must not carry readable
    // source. (Obfuscation beyond minification is impossible for MV3 and
    // harms CWS review; the extension holds no secrets anyway — all trust
    // decisions live server-side.)
    sourcemap: process.env.STORE_BUILD === "1" ? false : true,
    target: process.env.TARGET_BROWSER === "firefox" ? "firefox115" : "chrome114",
    minify: process.env.STORE_BUILD === "1" ? "esbuild" : false,
  },
});
