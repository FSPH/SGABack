import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // Arquivos e pastas ignorados
    ignores: ["node_modules", "dist", "prisma/seed.ts"],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node, // Ambiente Node.js (process, __dirname, etc)
      },
    },
    rules: {
      // Permite usar `any` sem erro — útil com Prisma e Hono
      "@typescript-eslint/no-explicit-any": "warn",
      // Permite ignorar erros de variáveis não usadas prefixadas com _
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_" },
      ],
      // Desabilita a regra que exige @ts-ignore com descrição
      "@typescript-eslint/ban-ts-comment": "off",
    },
  },
  // ─── Fronteiras entre módulos (espelho estático de src/architecture.test.ts) ───
  {
    // Infra comum não depende de módulo de negócio.
    files: ["src/platform/**/*.ts", "src/utils/**/*.ts", "src/lib/prisma.ts", "src/services/mailer.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["warn", { patterns: [{ group: ["**/modules/**"], message: "platform não importa modules/**" }] }],
    },
  },
  {
    // Chamada não conhece a Captação.
    files: ["src/modules/chamada/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["warn", { patterns: [{ group: ["**/captacao/**"], message: "chamada não importa modules/captacao/**" }] }],
    },
  },
  {
    // Captação só fala com a Chamada pela porta pública (modules/chamada/public).
    files: [
      "src/modules/captacao/**/*.ts",
      "src/**/captacao*.ts",
      "src/**/Captacao*.ts",
      "src/services/emailWorker.ts",
      "src/services/emailTemplates.ts",
    ],
    ignores: ["**/*.test.ts", "src/test/**"],
    rules: {
      "no-restricted-imports": [
        "warn",
        {
          patterns: [
            {
              group: ["**/chamada/**", "!**/chamada/public", "!**/chamada/public/**"],
              message: "captacao só importa da chamada via modules/chamada/public",
            },
            {
              group: ["**/models/Unit*", "**/models/Service*", "**/models/Ticket*", "**/models/OperatorDirectory*", "**/services/Ticket*", "./Ticket*", "./OperatorDirectory*", "**/shared/types*"],
              message: "captacao só importa da chamada via modules/chamada/public",
            },
          ],
        },
      ],
    },
  },
);
