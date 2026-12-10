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

Nada bloqueia o acesso de ninguém e não há chamada ao Stripe. `COBRANCA_ENABLED=false` por padrão.

Migrations (`prisma/migrations/20261218000001..3`, aditivas, idempotentes, transacionais): `billing_modules` (+semente `chamada`, `captacao`,
`analytics`, com as chaves reais do registro; **sem preço semeado**), `billing_module_prices`, `billing_contas` (+backfill), `billing_subscriptions`,
`billing_subscription_items` (guarda a versão de preço contratada), `billing_invoices`, `billing_stripe_events` (`stripe_event_id` UNIQUE),
`billing_regua` (+linha global), `billing_state_history`, `billing_audit_log`. Todos os models são **globais** no `TENANT_SCOPE`: a empresa é
`empresaId` explícito no repositório (`dbUnscoped` permitido só em `modules/cobranca/infra`).

### Permissões (registradas em `domain/permissions.ts`)

| Chave | Quem |
|---|---|
| `assinatura.ler`, `assinatura.gerir` | empresa (entram no teto que o super-admin define; rotas em `/api/admin/assinatura`, fatia 3) |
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

Ver `.env.example` (sem valores; **nunca commite segredos**). Só `COBRANCA_ENABLED=true` liga a integração com o Stripe.

| Variável | Padrão | Papel |
|---|---|---|
| `COBRANCA_ENABLED` | `false` | Liga gate, entitlements e a integração Stripe (checkout, portal, webhook, sincronização do catálogo). Desligada: tudo isso responde 503/fica pendente e **nada bloqueia ninguém**. |
| `BILLING_TIMEZONE` | `America/Sao_Paulo` | Fuso IANA em que se contam os dias de atraso. Inválido derruba o boot. |
| `STRIPE_SECRET_KEY` | vazio | `sk_test_...` (ou `rk_test_...`) fora de produção; `sk_live_...` **só** com `NODE_ENV=production` (senão o boot aborta). O modo (`livemode`) deriva do prefixo. |
| `STRIPE_WEBHOOK_SECRET` | vazio | `whsec_...` do endpoint (Dashboard) ou do `stripe listen` (local). |
| `BILLING_PUBLIC_BASE_URL` | vazio | Origem pública do front, sem barra final (`https://sga.exemplo.com.br`). Compõe as URLs de retorno do Checkout (`/admin/assinatura?checkout=sucesso\|cancelado`) e do Portal (`/admin/assinatura`). `https` em produção. |

`COBRANCA_ENABLED=true` **sem** as três últimas aborta o boot (`assertCobrancaConfig`, chamada por `bootChecks`); formatos inválidos também abortam, sem ecoar o valor.
`STRIPE_*`, `whsec_` e `sk_/rk_/pk_` são redigidos em logs (`platform/http/logRedact.ts`). `STRIPE_PUBLISHABLE_KEY` **não existe mais**: o cartão nunca toca o
front/back do SGA (Checkout e Portal são páginas do Stripe). Chaves de teste e de produção usam **bancos separados** (ids de Product/Price/Customer não valem entre modos).

## Fatia 2: estado de acesso, gate, entitlements e contas por empresa

Tudo só é **registrado** com `COBRANCA_ENABLED=true` (gate e entitlements); desligado, nada bloqueia nem corta. Sem Stripe: assinatura e faturas
vêm do banco (a sincronização com o Stripe é a fatia 3, abaixo). A conta de cobrança em TRIAL é criada ao criar empresa nova **sempre** (hook, mesmo desligado).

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

## Fatia 3 (esta): integração Stripe

### Arquitetura

`StripeGateway` (`infra/StripeGateway.ts`) é o **único** arquivo de produção que importa o SDK `stripe` (versão pinada em `package.json`; `apiVersion` fixa em
`STRIPE_API_VERSION`). Adapter da porta `PaymentGateway` (`application/ports.ts`); mapeia o SDK para modelos neutros (`domain/stripeModelos.ts`: só os campos necessários,
sem e-mail/nome de cliente) e traduz falhas em `GatewayError` (código seguro, nunca a mensagem do Stripe). `architecture.test.ts` e `eslint.config.js` proíbem qualquer outro
import de `stripe`. Os testes usam `FakePaymentGateway` (`src/test`) e payloads assinados localmente com o SDK (`generateTestHeaderString`): **nenhum teste usa rede**.
Sem `COBRANCA_ENABLED=true` + chaves o gateway é `null`: catálogo funciona (itens ficam pendentes), checkout/portal/webhook respondem 503.

Dinheiro: sempre **centavos inteiros** (BRL), gravados como o Stripe devolveu; **pró-rata e preview são sempre do Stripe** (nunca calculados aqui). Fatura de cartão não tem
vencimento no Stripe: `billing_invoices.due_date` = momento da finalização (quando a cobrança passa a ser devida), para a régua contar o atraso; boleto/Pix usa o `due_date` do Stripe.

### Pré-requisitos no Stripe (configuração, uma vez por conta/modo)

1. Conta com **BRL** e Billing habilitados. Chave secreta restrita (`rk_`) é aceita; precisa de escrita em Customers, Products, Prices, Subscriptions, Subscription Schedules,
   Checkout Sessions, Customer Portal e leitura em Invoices/Events.
2. **Meios de pagamento** (Settings > Payment methods): habilitar **Cartão**. O Checkout em `mode=subscription` só oferece métodos recorrentes (cartão).
3. **Boleto e Pix só existem na modalidade "fatura mensal com link"** (`collection_method=send_invoice`, vence em 7 dias): habilite *Boleto* e *Pix* nas configurações de meios de
   pagamento/faturas. O Stripe e-mail a fatura ao e-mail de cobrança (`email` do corpo em `POST /checkout`, gravado só no Customer do Stripe) e o pagador informa CPF/CNPJ e
   endereço na própria página da fatura (exigência do boleto). Cartão **não** aceita `send_invoice` no Checkout. Disponibilidade de Pix recorrente depende da conta; confirme no Dashboard.
4. **Customer Portal** (Settings > Billing > Customer portal): ative e publique a configuração (atualizar forma de pagamento, ver faturas, cancelar assinatura). Sem isso `POST /portal` falha (502).
5. **Webhook** (abaixo).
6. Depois de definir preços no SGA, rode `POST /api/platform/billing/modulos/:id/sincronizar` se algum módulo/preço ficou pendente (`stripeSincronizado=false`).

### Webhook (`POST /api/webhooks/stripe`)

Eventos a assinar (os 11 tratados): `checkout.session.completed`, `customer.subscription.created|updated|deleted|trial_will_end`,
`invoice.finalized|paid|payment_failed|payment_action_required|voided|marked_uncollectible`. Outros tipos são aceitos e marcados `IGNORED`.

- **Produção/homologação**: Dashboard > Developers > Webhooks > Add endpoint `https://<host>/api/webhooks/stripe`, selecione os eventos acima, copie o *Signing secret* (`whsec_...`) para `STRIPE_WEBHOOK_SECRET`.
- **Local**: `stripe listen --forward-to localhost:3002/api/webhooks/stripe --events checkout.session.completed,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,customer.subscription.trial_will_end,invoice.finalized,invoice.paid,invoice.payment_failed,invoice.payment_action_required,invoice.voided,invoice.marked_uncollectible`
  (imprime o `whsec_...` local: use-o em `STRIPE_WEBHOOK_SECRET`; a porta é a de `SERVER_PORT`). Teste com `stripe trigger invoice.paid` etc. (eventos sintéticos têm clientes que o SGA não conhece: viram `IGNORED`).

Montagem em `app.ts`: **sem `authMiddleware`** e **fora do `csrfOriginGuard`** (servidor-a-servidor; `/api/webhooks` nunca entra na lista de CSRF: `architecture.test.ts`). Rate limit por IP generoso (600/min).

Processamento (`application/WebhookService.ts`), nesta ordem:
1. Corpo **bruto** (`c.req.text()`, máx. 256 KB => 413) e `Stripe-Signature` verificada com `STRIPE_WEBHOOK_SECRET` **antes de qualquer I/O**: inválida/ausente => **400**, nenhuma escrita.
2. `livemode` do evento diferente do da chave => `IGNORED` (200).
3. Idempotência: `INSERT` em `billing_stripe_events` (`stripe_event_id` UNIQUE). `PROCESSED`/`IGNORED` repetido => 200 `duplicado` sem refazer; `RECEIVED`/`FAILED` => reprocessa (`attempts + 1`).
4. Empresa = `billing_contas.stripe_customer_id` do cliente do evento, com cross-check de `metadata.empresa_id` (divergência => `FAILED` + log, nada gravado). Cliente desconhecido sem metadata => `IGNORED`; com metadata => `FAILED`.
5. Como a **ordem de chegada não é confiável**, o handler busca o objeto **mais recente** no Stripe (fallback: o payload do evento) e grava sob **lock por empresa** (`pg_advisory_xact_lock`) com **guarda monotônica**
   (`stripe_updated_at`: a leitura do Stripe vale a hora da busca; o payload vale a hora do evento; dado mais antigo que o gravado é descartado). Fatura: a assinatura é sincronizada antes (ligação e status atualizados).
6. Marca `facts_verified_at = agora`, **reavalia a empresa** (`AvaliacaoService`, origem `stripe`: pagar melhora o estado na hora; fatura vencida segue a régua) e invalida o cache do gate/entitlements. Só então o evento vira `PROCESSED`.
7. Qualquer falha => `FAILED` (`last_error` = só nome/código do erro) e **500** genérico (o Stripe reentrega, com backoff, por até ~3 dias; a reconciliação reprocessa os `FAILED` depois disso).

Payload gravado (`billing_stripe_events.payload`): o evento **minimizado** (ids, status, valores em centavos, datas, ids de assinatura/cliente; **sem e-mail, nome, endereço ou telefone**). Retenção
recomendada: 90 dias para `PROCESSED`/`IGNORED` (`DELETE FROM billing_stripe_events WHERE status IN ('PROCESSED','IGNORED') AND received_at < now() - interval '90 days'`; a rotina agendada é da fatia 6); `FAILED` é mantido até resolver.

### Rotas da empresa (`/api/admin/assinatura`, antes de `/api/admin`, superfície `auth_assinatura`: alcançáveis mesmo com a conta restrita/suspensa)

`empresaId` **só do token** (corpo/query com empresa são recusados/ignorados; super-admin sem empresa => 403). Ler: `assinatura.ler` ou `assinatura.gerir`; mudar: `assinatura.gerir`. Mutações: rate limit 20/min por empresa+usuário, corpo máx. 16 KB.

| Método | Caminho | O que faz |
|---|---|---|
| GET | `/` | Estado de acesso, trial, assinatura (status, método `cartao\|boleto_pix`, fim do período), módulos contratados (preço **contratado**, `pendingRemovalAt`), total mensal, fatura em aberto (link) e `banner` |
| GET | `/faturas` | Últimas 24 faturas (valores do Stripe, `hostedInvoiceUrl`) |
| GET | `/modulos` | Catálogo à venda (ativos com preço) + `contratado`/`disponivel`; não expõe ids do Stripe |
| POST | `/checkout` | `{ modulos: ["chamada",...], metodo: "cartao"\|"boleto_pix", email? }` => `{ url }` |
| POST | `/portal` | => `{ url }` do Customer Portal (meios de pagamento, faturas, cancelar) |
| PUT | `/modulos` | `{ modulos: [...] }` = conjunto DESEJADO. `?preview=true` devolve o **preview do Stripe** (invoice preview) sem alterar nada |

- **Cartão**: Checkout (`mode=subscription`), um item por módulo (`quantity 1`, preço = `stripe_price_id` da versão vigente), `metadata.empresa_id`, locale pt-BR. Se o trial local ainda corre e acaba em >= 49 h,
  `subscription_data.trial_end = trial_ends_at` (o Checkout exige >= 48 h; trial mais curto não vai ao Stripe e a cobrança começa no ato).
- **Boleto/Pix**: o servidor cria a assinatura (`send_invoice`, `days_until_due=7`, trial_end se houver trial) e devolve o link da primeira fatura (`null` durante o trial: a fatura chega por e-mail no fim dele). Exige `email`.
- Customer criado **sob demanda** (`metadata.empresa_id`, idempotency key `cliente-empresa-<id>`) e gravado em `billing_contas.stripe_customer_id`. Empresa isenta => 422; já assinante => 409 (use `PUT /modulos` ou o portal).
- Núcleo (`identidade`, `cobranca`) nunca é módulo, logo nunca vira item. Módulo inativo/sem preço/não sincronizado => 422.
- **Adicionar módulo**: vale na hora; o Stripe calcula e cobra o pró-rata (`proration_behavior=always_invoice`). **Remover**: continua contratado até o fim do período (`pending_removal_at`), via Subscription Schedule
  (fase atual + fase sem o módulo; sem estorno); pedir o módulo de volta cancela a remoção. Quem já é contratado **mantém a versão de preço contratada**; só o módulo novo entra pelo preço vigente. Ação auditada (`assinatura.modulos_alterados`).
  `PUT /modulos` exige assinatura vigente (409 `SEM_ASSINATURA_VIGENTE`) e pelo menos um módulo (cancelar = portal).
- Falha do Stripe => **502** `{ code: "STRIPE_ERROR" }` sem a mensagem do provedor; sem integração => **503**.

### Catálogo x Stripe (super-admin)

Criar módulo cria o **Product**; criar preço cria o **Price** (BRL, mensal, centavos inteiros). Idempotency keys estáveis (`modulo-<code>-product`, `preco-<id>-price`). A sincronização acontece **depois** de gravar localmente e é
tolerante: falhou => o módulo/preço fica **pendente** (`stripeProductId`/`stripePriceId` nulos, `stripeSyncError` = código curto) e a criação não falha. `POST /api/platform/billing/modulos/:id/sincronizar` tenta de novo
(Product e Price vigente pendentes; 502 se falhar de novo). Renomear módulo **não** atualiza o nome do Product no Stripe (ajuste manual no Dashboard). Preço nunca é editado: nova versão = novo Price.

### Reconciliação (super-admin)

`POST /api/platform/billing/empresas/:id/reconciliar` (`plataforma.cobranca.gerir`): lê do Stripe as assinaturas e as últimas 24 faturas do cliente (+ cada fatura local ainda aberta que não veio na lista), **grava o que o Stripe diz**, lista as
divergências (`tipo`, `id`, `campo`, `local`, `stripe`) e as registra em `billing_state_history` (`reason=reconciliacao_divergencia`), reprocessa os eventos `FAILED` daquele cliente, renova `facts_verified_at`, reavalia e audita (`conta.reconciliada`).
Empresa sem cliente no Stripe => `semClienteStripe: true`. O **agendamento** por job é da fatia 6.

### Migration

`20261219000001_cobranca_stripe` (aditiva, idempotente): `billing_modules.stripe_product_id|stripe_sync_error`, `billing_module_prices.stripe_price_id|stripe_sync_error`, `billing_subscriptions.collection_method|stripe_updated_at`,
`billing_subscription_items.pending_removal_at`, `billing_invoices.stripe_updated_at`, `billing_stripe_events.status` (`RECEIVED|PROCESSED|FAILED|IGNORED`). Aplicar antes de ligar `COBRANCA_ENABLED`.

## Fatia 6: jobs, reconciliação agendada e limpeza LGPD

### Jobs (`src/modules/cobranca/infra/jobs/cobrancaJobs.ts`)

Iniciados em `src/index.ts` apenas se `COBRANCA_ENABLED=true`; cada job devolve um `JobHandle` para shutdown limpo.

| Job | Intervalo | Primeira execução | Advisory lock seed |
|---|---|---|---|
| `avaliacaoJob` | 24 h | 60 s após o boot (catch-up) | `7301` |
| `reconciliacaoJob` | 6 h | 5 min após o boot | `7302` |
| `limpezaEventosJob` | 24 h | 90 s após o boot | — (global) |

**Advisory lock** (`pg_try_advisory_lock(seed, empresaId::bigint)`, session-level): garante que em ambientes com múltiplas réplicas (Railway, etc.) apenas uma instância processa cada empresa por rodada. Se não obtiver o lock, a empresa é pulada silenciosamente. O lock é liberado em bloco `finally` após o processamento.

#### Avaliação diária
- Roda `forEachEmpresa({ surface: "jobs" })`: pula empresas SUSPENSA/CORTADA (o gate não libera jobs para elas).
- Chama `AvaliacaoService.reavaliar(empresaId)` para cada empresa liberada.
- Falha de uma empresa não derruba as demais (erro logado por empresa).

#### Reconciliação periódica
- Percorre `billing_contas` com `stripe_customer_id IS NOT NULL` (dbUnscoped, empresaId explícito).
- Pula empresa inativa ou sem integração Stripe disponível (gateway null => `COBRANCA_UNAVAILABLE` capturado silenciosamente).
- Chama `ReconciliacaoService.reconciliar(null, empresaId)` e loga as divergências encontradas.

#### Limpeza de eventos LGPD
- Atua em `billing_stripe_events` (tabela global, sem `empresa_id`): `dbUnscoped` permitido neste diretório.
- Registros com `received_at < agora - 90 dias` e `status IN ('PROCESSED','IGNORED')`: substituição do `payload` por `'{}'::jsonb` e status=`IGNORED`.
- O `stripe_event_id` é preservado para garantir idempotência de webhooks futuros.
- Registros `FAILED` são mantidos até resolução manual.

### Operação

**Monitorar estado por empresa:**
```sql
SELECT e.slug, bc.access_state, bc.access_state_since, bc.next_review_at, bc.stripe_customer_id
FROM billing_contas bc JOIN empresa_operadoras e ON e.id = bc.empresa_id
ORDER BY bc.access_state, e.slug;
```

**Histórico de mudanças de estado:**
```sql
SELECT * FROM billing_state_history WHERE empresa_id = <id> ORDER BY created_at DESC LIMIT 20;
```

**Forçar reconciliação manualmente (super-admin):**
```
POST /api/platform/billing/empresas/:id/reconciliar
Authorization: Bearer <token-super-admin>
```

**Verificar eventos com falha:**
```sql
SELECT stripe_event_id, last_error, attempts, received_at FROM billing_stripe_events
WHERE status = 'FAILED' ORDER BY received_at DESC;
```

**Ativar `COBRANCA_ENABLED`:**
1. Configure as três variáveis obrigatórias: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `BILLING_PUBLIC_BASE_URL`.
2. Aplique todas as migrations (`prisma migrate deploy`).
3. Defina `COBRANCA_ENABLED=true` e reinicie o processo.
4. O boot valida as variáveis e aborta se qualquer uma estiver ausente ou inválida.
5. Rode `POST /api/platform/billing/modulos/:id/sincronizar` para módulos/preços pendentes.

### Tabela de erros comuns

| Sintoma | Causa provável | Resolução |
|---|---|---|
| Boot aborta com `COBRANCA_ENABLED=true exige STRIPE_SECRET_KEY` | Variável ausente ou em branco | Preencha as três variáveis (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `BILLING_PUBLIC_BASE_URL`) |
| Boot aborta com `sk_live_ só é aceita com NODE_ENV=production` | Chave de produção em dev/homologação | Use `sk_test_...` fora de produção; chaves de teste e live usam bancos Stripe separados |
| Webhook retorna 400 `Assinatura inválida` | `STRIPE_WEBHOOK_SECRET` não bate com o endpoint | Copie o `whsec_...` exato do Dashboard (ou do `stripe listen`) para `STRIPE_WEBHOOK_SECRET` |
| Webhook 400 em desenvolvimento | Usando o secret do Dashboard ao invés do `stripe listen` | Em dev, use o secret impresso pelo `stripe listen` (muda a cada sessão) |
| Módulo/preço com `stripeSincronizado=false` | Falha na sincronização com o Stripe durante a criação | Rode `POST /api/platform/billing/modulos/:id/sincronizar`; veja `stripeSyncError` para o código de falha |
| Checkout retorna 503 | `COBRANCA_ENABLED=false` ou gateway null (chaves ausentes) | Certifique-se de que `COBRANCA_ENABLED=true` e que as chaves estão preenchidas |
| `livemode` divergente no webhook | Evento de um modo (live/test) chegou para chave do outro modo | Verifique se `STRIPE_SECRET_KEY` e o endpoint de webhook são do mesmo modo; evento é marcado `IGNORED` |
| Eventos `FAILED` acumulando | Webhook falhou em processar (5xx) e o Stripe reentregou | Veja `last_error` em `billing_stripe_events`; o job de reconciliação reprocessa automaticamente |
| Advisory lock nunca liberado | Processo morreu durante o job | O Postgres libera automaticamente ao fechar a conexão; em pool, o lock some junto com a conexão devolvida ao pool |
