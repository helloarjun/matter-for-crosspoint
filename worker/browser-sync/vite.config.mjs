import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
export default defineConfig({
  root: path("./"),
  base: "./",
  build: {
    outDir: path("../../dist/browser-sync/"),
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: { input: path("./sync.html") }
  }
});
