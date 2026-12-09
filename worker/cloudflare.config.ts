import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "matter-crosspoint",
    entrypoint: "./index.mjs",
    compatibilityDate: "2026-12-01",
    env: { MATTER_API_TOKEN: bindings.secret(), READER_KEY: bindings.secret() },
    observability: { enabled: false }
  }
});
