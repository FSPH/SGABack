import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

/** O SDK do Stripe só entra por src/modules/cobranca/infra/StripeGateway.ts (Adapter da porta PaymentGateway). Repetido em cada bloco de no-restricted-imports (a regra não mescla). */
const STRIPE_SDK = { paths: [{ name: "stripe", message: "o SDK do Stripe só é importado em modules/cobranca/infra/StripeGateway.ts" }], patterns: [{ group: ["stripe/*"], message: "o SDK do Stripe só é importado em modules/cobranca/infra/StripeGateway.ts" }] };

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
    // O SDK do Stripe só no StripeGateway (Adapter). Os blocos de módulo abaixo repetem STRIPE_SDK porque sobrescrevem esta regra.
    files: ["**/*.ts"],
    ignores: ["**/*.test.ts", "src/test/**", "src/modules/cobranca/infra/StripeGateway.ts"],
    rules: { "no-restricted-imports": ["error", STRIPE_SDK] },
  },
  {
    // Infra comum não depende de módulo de negócio.
    files: ["src/platform/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": ["error", { ...STRIPE_SDK, patterns: [...STRIPE_SDK.patterns, { group: ["**/modules/**"], message: "platform não importa modules/**" }] }],
    },
  },
  {
    // Chamada não conhece a Captação.
    files: ["src/modules/chamada/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          ...STRIPE_SDK,
          patterns: [
            ...STRIPE_SDK.patterns,
            { group: ["**/captacao/**"], message: "chamada não importa modules/captacao/**" },
            { group: ["**/identidade/**"], message: "chamada não importa modules/identidade/**" },
            { group: ["**/cobranca/**"], message: "chamada não importa modules/cobranca/**" },
          ],
        },
      ],
    },
  },
  {
    // Captação só fala com a Chamada pela porta pública (modules/chamada/public).
    files: ["src/modules/captacao/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          ...STRIPE_SDK,
          patterns: [
            ...STRIPE_SDK.patterns,
            {
              group: ["**/chamada/**", "!**/chamada/public", "!**/chamada/public/**"],
              message: "captacao só importa da chamada via modules/chamada/public",
            },
            { group: ["**/identidade/**"], message: "captacao não importa modules/identidade/**" },
            { group: ["**/cobranca/**"], message: "captacao não importa modules/cobranca/**" },
          ],
        },
      ],
    },
  },
  {
    // Identidade só importa a platform (nunca Chamada/Captação).
    files: ["src/modules/identidade/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { ...STRIPE_SDK, patterns: [...STRIPE_SDK.patterns, { group: ["**/chamada/**", "**/captacao/**", "**/cobranca/**"], message: "identidade só importa platform/** (não importa chamada/captacao/cobranca)" }] },
      ],
    },
  },
  {
    // Cobrança só importa a platform (nunca Chamada/Captação/Identidade); ninguém importa a cobrança (só a composição: app.ts/index.ts).
    files: ["src/modules/cobranca/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { ...STRIPE_SDK, patterns: [...STRIPE_SDK.patterns, { group: ["**/chamada/**", "**/captacao/**", "**/identidade/**"], message: "cobranca só importa platform/** (não importa chamada/captacao/identidade)" }] },
      ],
    },
  },
  {
    // O Adapter do Stripe: único que importa o SDK; mantém a fronteira de módulos da cobrança.
    files: ["src/modules/cobranca/infra/StripeGateway.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["**/chamada/**", "**/captacao/**", "**/identidade/**"], message: "cobranca só importa platform/** (não importa chamada/captacao/identidade)" }] }],
    },
  },
  {
    // dbUnscoped() (sem filtro de tenant) só na allowlist (espelho de DBUNSCOPED_ALLOWLIST em src/architecture.test.ts).
    files: ["src/**/*.ts"],
    ignores: ["**/*.test.ts", "src/modules/identidade/infra/**", "src/modules/cobranca/infra/**", "src/platform/tenant/**", "src/platform/db/**", "src/modules/chamada/http/middleware/publicTenant.ts", "src/modules/captacao/http/middleware/publicTenant.ts", "src/modules/captacao/infra/hemovida/convocacaoRespostaPrisma.ts", "src/modules/captacao/infra/hemovida/convocacaoEnvioConversaPrisma.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "Identifier[name='dbUnscoped']", message: "dbUnscoped() só em identidade/infra, cobranca/infra, platform/tenant|db e scripts (isolamento por empresa)" },
      ],
    },
  },
);
