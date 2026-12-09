# Cobrança (Stripe Billing por empresa)

Módulo `src/modules/cobranca/`. Só importa `platform/`; ninguém o importa além de `app.ts`/`index.ts`
(`src/architecture.test.ts` e `eslint.config.js`). Camadas: `domain/` (puro) → `application/` (casos de uso + `ports.ts`) →
`infra/` (Prisma) → `http/` (Hono + zod). Composição em `compose.ts`/`index.ts`.

## Decisões de produto

- Stripe Billing recorrente **mensal em BRL**; **todas as empresas pagam, exceto a `padrao`** (isenta permanente).
- **Preço por módulo**, parametrizável pelo super-admin; **catálogo de módulos editável** (`code` imutável, nome, descrição, ativo, ordem,
  `permission_modules`). O **Núcleo** (módulos de permissão `identidade` e `cobranca`) é sempre livre e nunca entra num módulo cobrável.
- Preço **versionado e imutável**: mudou o preço = linha nova em `billing_module_prices` (a anterior só perde `is_current`); uma versão corrente por
  módulo (índice parcial); centavos inteiros, `> 0`, `brl`, `month` (CHECKs). Mudança exige **motivo** e é auditada.
- Régua de inadimplência **parametrizável** (global + override por empresa, campo a campo). Dias **após o vencimento**, estritamente crescentes:
  `aviso < restrita < suspensa < cortada`. Padrão: trial 14 dias (0 = sem trial), aviso 0 (no vencimento), restrita 10, suspensa 30, cortada 60,
  `stale_hours` 48 (idade máxima de um fato do Stripe antes de reverificar).
- **Isenção por empresa** (`billing_contas.exempt` + motivo). Backfill da migration: **toda empresa existente** vira isenta (`legado`; a Padrão, `padrao`).
  Empresas novas nascerão não isentas em TRIAL (criação da conta: fatia seguinte).
- Estados de acesso: `ISENTA | TRIAL | ATIVA | AVISO | RESTRITA | SUSPENSA | CORTADA` (CHECK; `exempt <=> ISENTA`).

## Fatia 1 (esta): fundação, SEM gate

Nada bloqueia o acesso de ninguém e não há chamada ao Stripe. `COBRANCA_ENABLED=false` por padrão (hoje só é lido e logado no boot).

Migrations (`prisma/migrations/20261218000001..3`, aditivas, idempotentes, transacionais): `billing_modules` (+semente `chamada`, `captacao`,
`analytics`, com as chaves reais do registro; **sem preço semeado**), `billing_module_prices`, `billing_contas` (+backfill), `billing_subscriptions`,
`billing_subscription_items` (guarda a versão de preço contratada), `billing_invoices`, `billing_stripe_events` (`stripe_event_id` UNIQUE),
`billing_regua` (+linha global), `billing_state_history`, `billing_audit_log`. Todos os models são **globais** no `TENANT_SCOPE`: a empresa é
`empresaId` explícito no repositório (`dbUnscoped` permitido só em `modules/cobranca/infra`).

### Permissões (registradas em `domain/permissions.ts`)

| Chave | Quem |
|---|---|
| `assinatura.ler`, `assinatura.gerir` | empresa (entram no teto que o super-admin define; ainda sem rota nesta fatia) |
| `plataforma.cobranca.gerir` | só super-admin (`platformOnly`); o super-admin recebe **todas** as chaves `platformOnly` do catálogo |

### Rotas (super-admin, montadas antes de `/api/platform` da identidade; guard `plataforma.cobranca.gerir`)

| Método | Caminho | Observação |
|---|---|---|
| GET / POST | `/api/platform/billing/modulos` | lista com preço atual / cria (`code` imutável; chaves validadas contra o registro) |
| PUT | `/api/platform/billing/modulos/:id` | nome, descrição, chaves, ativo, ordem (`code` é rejeitado) |
| GET / POST | `/api/platform/billing/modulos/:id/precos` | histórico / nova versão `{ amountCents, motivo }` (igual ao atual = 409) |
| GET / PUT | `/api/platform/billing/regua` | régua global; PUT exige os 6 campos + `motivo`; ordem inválida = 422 |

Erros: `{ error, message, code }`; 400 validação, 401/403 auth, 404, 409 conflito, 422 regra de negócio. Toda escrita grava
`billing_audit_log` (ator, ação, motivo, antes/depois) na mesma transação.

## Variáveis de ambiente

`COBRANCA_ENABLED` (`false`), `BILLING_TIMEZONE` (`America/Sao_Paulo`; inválido derruba o boot), `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_PUBLISHABLE_KEY` (vazias; entram com a integração). Ver `.env.example`.

## Próximas fatias (fora desta)

Criar a conta de cobrança ao criar empresa (TRIAL), checkout/portal e sincronização com o Stripe (webhook idempotente em `billing_stripe_events`),
cálculo do estado de acesso pela régua + override por empresa (`resolverRegua` já existe no domínio), gate por módulo (permissões efetivas) e UI.
