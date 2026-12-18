import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "captacao-consent-seed": "scripts/captacao-consent-seed.ts",
    "auth-seed-superadmin": "scripts/auth-seed-superadmin.ts",
  },
  format: ["esm"],
  clean: true,
});
