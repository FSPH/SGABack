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
);
