import { defineConfig } from "vitest/config";

/**
 * Vitest config, separate from vite.config.ts so the web-extension build
 * plugins never run against unit tests.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
