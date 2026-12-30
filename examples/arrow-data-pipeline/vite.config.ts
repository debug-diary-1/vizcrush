import { defineConfig } from "vite-plus";

export default defineConfig({
  optimizeDeps: {
    exclude: ["@vizcrush/aggregate", "@vizcrush/downsample"],
  },
});
