import { defineConfig } from "vite-plus";
export default defineConfig({
  optimizeDeps: {
    exclude: ["@vizcrush/core", "@vizcrush/bin", "@vizcrush/aggregate", "@vizcrush/spatial"],
  },
});
