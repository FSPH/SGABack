import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "captacao-consent-seed": "scripts/captacao-consent-seed.ts",
    "auth-seed-superadmin": "scripts/auth-seed-superadmin.ts",
  },
  format: ["esm"],
  clean: true,
  // mysql2 usa require() dinâmico internamente e quebra quando bundlado pelo esbuild.
  // O Dockerfile instala node_modules em produção (npm ci --omit=dev), então não precisa estar no bundle.
  external: ["mysql2"],
});
