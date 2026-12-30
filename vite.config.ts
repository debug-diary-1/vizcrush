import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    // `test/` holds repo-level integration tests that cannot live inside a
    // package: the bundler guard has to build a real app against the published
    // shape of the workspace, not import it as a module.
    include: [
      "packages/*/src/**/*.test.ts",
      "benchmarks/**/*.test.ts",
      "benchmarks/**/*.test.mjs",
      "scripts/**/*.test.mjs",
      "test/**/*.test.ts",
    ],
    fsModuleCache: true,
    globals: true,
    testTimeout: 30000,
  },
  lint: {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
  },
});
