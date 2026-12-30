import { defineConfig } from "vite-plus";
export default defineConfig({
  optimizeDeps: { exclude: ["@vizcrush/core", "@vizcrush/ai", "@vizcrush/downsample"] },
});
