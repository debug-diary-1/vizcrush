import { defineConfig } from "vite-plus";

export default defineConfig({
  optimizeDeps: {
    exclude: ["@vizcrush/core", "@vizcrush/downsample", "@vizcrush/bin"],
  },
});
