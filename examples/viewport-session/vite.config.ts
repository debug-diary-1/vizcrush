import { defineConfig } from "vite-plus";

export default defineConfig({
  worker: {
    format: "es",
  },
  optimizeDeps: {
    exclude: ["@vizcrush/downsample"],
  },
});
