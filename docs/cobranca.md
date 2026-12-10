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

## Fatia 1: fundação, SEM gate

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

## Fatia 2 (esta): estado de acesso, gate, entitlements e contas por empresa

Tudo só é **registrado** com `COBRANCA_ENABLED=true` (gate e entitlements); desligado, nada bloqueia nem corta. Sem Stripe: assinatura e faturas
ainda vêm do banco (a sincronização é a fatia 3). A conta de cobrança em TRIAL é criada ao criar empresa nova **sempre** (hook, mesmo desligado).

### Estado = função pura dos fatos (`domain/avaliadorDeAcesso.ts`)

Entradas: isenção, `trial_ends_at`, assinatura (vigente = `active|trialing|past_due`), faturas em aberto com `due_date`, `facts_verified_at`,
régua resolvida (`resolverRegua`: global + override), `now` e `BILLING_TIMEZONE`. Saída: estado + próxima revisão (`next_review_at`).
- **Atraso** = dias de **calendário no fuso** entre o vencimento da fatura em aberto mais antiga e agora. Sem assinatura vigente, o fim do trial
  (ou o encerramento da assinatura) conta como vencimento. `trial_days = 0` => a conta já nasce vencida (AVISO com aviso = 0).
- **Degraus**: `d >= aviso` AVISO, `>= restrita` RESTRITA, `>= suspensa` SUSPENSA, `>= cortada` CORTADA; antes disso ATIVA (ou TRIAL no teste).
- **Só piora com fatos frescos** (`facts_verified_at` dentro de `stale_hours`); **melhorar é imediato** (pagar volta a ATIVA na hora). Sem nada do
  Stripe (sem assinatura e sem faturas) os fatos são locais e contam como frescos.
- Reavaliação: `AvaliacaoService` grava `access_state/since/next_review_at` + `billing_state_history` (escrita otimista, sem histórico duplicado). O
  gate reavalia sozinho quando `next_review_at` vence (máx. 6 h): o tempo passando muda o estado sem job.

### Política por superfície (`domain/politicaDeAcesso.ts`)

Superfícies: `auth_assinatura` (`/api/auth/*`, `/api/admin/assinatura/*`), `admin_leitura`, `admin_escrita`, `operacao` (operador, fila, mover senha,
liberar sala, atendimento da Captação), `publico` (totem, painel, acompanhamento, agendamento sem login, vídeos, WebSocket anônimo), `jobs`.
Classificação das rotas autenticadas: `platform/billing/surfaceOf.ts` (pura).

| Estado | auth_assinatura | admin_leitura | admin_escrita | operacao | publico | jobs |
|---|---|---|---|---|---|---|
| ISENTA / TRIAL / ATIVA | sim | sim | sim | sim | sim | sim |
| AVISO (só banner) | sim | sim | sim | sim | sim | sim |
| RESTRITA | sim | sim | **não** | sim | sim | sim |
| SUSPENSA / CORTADA | sim | **não** | **não** | **não** | **não** | **pulados** |

Dados são mantidos; ao pagar, reativa na hora. Bloqueio: **HTTP 402** `{ error, message, code: BILLING_RESTRICTED|BILLING_SUSPENDED, state }`;
header `X-Billing-State` em qualquer estado diferente de ATIVA. Super-admin (empresaId null) nunca passa pelo gate. O gate **nunca lança nem
nega por erro** (fail-open com log; usa o cache vencido, TTL 30 s, se houver). Pontos: `authMiddleware` (após auth, antes do tenant), resolvers
públicos da Chamada e da Captação, `videosAccess`, handshake do WebSocket (anônimo = `publico`, logado = `operacao`; recusa 402) e
`forEachEmpresa(..., { surface: "jobs" })` (e-mail e varredura de salas; **não** a retenção LGPD).

### Entitlements (módulos contratados)

`EntitlementPort` (platform): permissões efetivas ∩ chaves dos módulos contratados. `all: true` para isenta, TRIAL, sem conta ou sem assinatura vigente
(o bloqueio fica com o gate); com assinatura vigente: chaves dos módulos + **Núcleo** (identidade e cobrança, nunca cortado). `entitlements_version`
(incrementa em mudança de estado, isenção e trial) entra na chave do cache de permissões do provider local. `PermissionDef.ceilingExempt`
(`assinatura.ler/gerir`): alcançável mesmo com teto antigo, e concedível a papéis.

### Rotas novas (super-admin, `/api/platform/billing`, `plataforma.cobranca.gerir`)

| Método | Caminho | Observação |
|---|---|---|
| GET | `/empresas?estado=&isenta=&busca=` | estado de acesso por empresa |
| GET | `/empresas/:id` | conta + `reguaEfetiva` + `reguaOverride` |
| PUT | `/empresas/:id/isencao` | `{ exempt, motivo }`; a isenção `padrao` é permanente (422) |
| PUT | `/empresas/:id/trial` | `{ trialEndsAt (ISO), motivo }` |
| POST | `/empresas/:id/reavaliar` | reavaliação manual |
| GET / PUT / DELETE | `/empresas/:id/regua` | override campo a campo (null/ausente herda); resultado mesclado validado (422); motivo obrigatório |

Todas as escritas auditam em `billing_audit_log`; empresa sem conta de cobrança => 404.

## Próximas fatias (fora desta)

Checkout/portal e sincronização com o Stripe (webhook idempotente em `billing_stripe_events`, `facts_verified_at`, reavaliação por evento), rotas
`/api/admin/assinatura/*` da empresa e UI.
