import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // web/ code imports its own modules as "@/..." (web/tsconfig.json paths).
    alias: [{ find: /^@\//, replacement: fileURLToPath(new URL("./web/", import.meta.url)) }],
  },
  // web/ components are .tsx (tsconfig jsx: preserve) - compile with the automatic runtime in tests.
  esbuild: { jsx: "automatic" },
  test: {
    include: ["src/**/*.test.ts", "web/lib/**/*.test.ts", "web/app/**/*.test.ts"],
    exclude: ["src/scan/tests/**"],
  },
});
