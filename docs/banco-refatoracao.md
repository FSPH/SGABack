# Refatoração do banco SGA — diagnóstico e plano em fases

## Regras obrigatórias para escrever migrations

### ❌ Nunca incluir BEGIN/COMMIT no SQL da migration
O Prisma já envolve cada migration em transação automaticamente. Ter `BEGIN;` e `COMMIT;`
explícitos dentro do arquivo faz o `COMMIT` fechar a transação do Prisma prematuramente.
Quando qualquer instrução falha, todos os erros seguintes viram `current transaction is aborted`
em vez de mostrar a falha real — tornando o diagnóstico impossível.

**Sintoma:** `ERROR: current transaction is aborted, commands ignored until end of transaction block`
**Causa:** `BEGIN/COMMIT` explícito no SQL da migration interagindo com a transação do Prisma.
**Fix de produção:** rodar o SQL manualmente no psql, depois reiniciar o container.

### ✅ Padrão correto
```sql
-- Sem BEGIN; e sem COMMIT; — o Prisma gerencia a transação
SET LOCAL lock_timeout = '15s';
CREATE TABLE IF NOT EXISTS ...;
ALTER TABLE ...;
```

---

## Contexto
Pedido: analisar o schema (`SGABack/prisma/schema.prisma`, 36 modelos, módulos **chamada** e **captação**) para uma refatoração cobrindo integridade/deploy, limpeza de legado, normalização e performance. Entrega desta etapa: diagnóstico + plano faseado; cada fase vira um ciclo próprio do `dev-pipeline` (com `migration-safety` + `release-engineer`, `security-engineer`, `compliance-lgpd` onde houver PII/consentimento).

## Diagnóstico (achados principais)

### A. Deploy / integridade — CRÍTICO
1. **Prod usa `prisma db push`, nunca `migrate deploy`** (`Dockerfile:37`, prisma 7.8.0 fixo ≠ `^7.10.1` do package.json). As migrations SQL são aplicadas **à mão** (`docs/captacao.md:459-461`).
2. **Índices parciais não estão no schema** → o `db push` a cada boot tende a **dropá-los**: `captacao_agendamentos_person_day_active_key` (1 agendamento ativo/pessoa/dia), `one_draft_key`/`one_published_key` (questionário), `ticket_id_key` (check-in idempotente), `retention_idx`, `pending_expiry_idx`, `sent_at_idx`, `pending_created_at_idx`. Nada alerta (`captacaoReadiness.ts` só checa triggers). **Não confirmado contra o banco real** — fase 0 confirma.
3. **Sem baseline**: não há migration que crie units/tickets/services/rooms…; a 1ª migration já faz ALTER. `migrate deploy` em banco vazio falha; banco novo via README (só push) nasce **sem CHECKs/triggers/índices parciais**. Migrations 20260818 e 20260922 não são idempotentes.
4. Nenhum teste roda migrations em Postgres real (`captacaoMigrations.test.ts` é regex sobre texto).
5. Drop de coluna sem `--accept-data-loss` trava o boot (`&&` + `restart: unless-stopped` → loop).

### B. Chamada
- **Cascade destrutivo**: `DELETE /admin/units/:id` e `/admin/services/:id` apagam **todo o histórico** de tickets e `ticket_events` (`onDelete: Cascade`, schema:163-164). Fallback "Serviço removido" (`AdminController.ts:190`) nunca dispara.
- **Junções sem UNIQUE**: `service_rooms`, `workflow_step_rooms`, `display_panel_services`, `display_panel_rooms`; `skipDuplicates` (`admin.ts:223`) é no-op sem unique; diff de salas sem transação. Falta unique `workflow_steps(workflow_id, step_order)`.
- **`Ticket.calledRooms`** CSV com LIKE não indexável (`DisplayController.ts:58-70`) e **incompleto** (`callNext` não grava, `OperatorController.ts:520`). `ticket_events` (event `called` + `room_id`) já tem o dado completo.
- **Colunas mortas**: `DisplaySettings.priorityText1..4/priorityEmoji1..4` (display usa `PriorityType`), `Ticket.rating`; semi-mortas: `WorkflowStep.isOptional`, `DisplaySettings.serviceId` (fallback legado).
- **Strings sem domínio**: `Ticket.status` (inclui `perdida` vs `perdido` legado), `Room.roomType` (front `guiche/sala/consultorio` vs seed `desk/office/med`), `mediaType`. `Ticket.priorityType` sem FK para `priority_types.code`; `Service.priorityCriteria` é CSV de codes.
- **FKs**: operadores vêm do barramento externo → sem FK possível (ok). `Service.unitId` sem FK (null = global; Totem filtra `=== unitId` e esconde globais — bug à parte).
- **Tipos/nomes**: tabelas da chamada com colunas `"createdAt"/"updatedAt"` camelCase e `timestamp` sem fuso (código compensa com `AT TIME ZONE 'UTC'`); captação já é `created_at` + `timestamptz(3)`.
- **Índices** (fila/display/numeração filtram `createdAt >= startOfDay`):
  - faltam: `tickets(status, service_id, createdAt)`, `tickets(service_id, createdAt)`, `tickets(room_id, status, createdAt)`, `tickets(room_id, called_at desc)`.
  - redundantes: `tickets[unit_id]` (coberto por `[unit_id, createdAt]`), `tickets[status]` isolado, `workflow_steps[workflow_id]`, `room_occupancies[room_id]`.

### C. Captação
- **Legado na agenda**: `slot_interval_minutes` (só o trigger-ponte `captacao_regras_fill_interval` e o `capacity_check` dependem); `privacy_notice`, `consent_version`, `health_consent_text`, `guardian_consent_text` (só lidos por `captacaoConsentReport.ts:59`; e `findAll/findById` sem `select` carregam esses TEXT).
- **Prova legada** `captacao_consent_versions`: código não lê/escreve; tem bloqueio de UPDATE mas **não de DELETE/TRUNCATE** e FK **CASCADE** (agenda sem agendamento apaga a prova).
- `consent_source` default ainda `'AGENDA'` (novos são sempre GLOBAL); `consent_source_check` está **NOT VALID**.
- **Índices**: faltam `agendamentos(slot_date, slot_start, id)` (dia/calendário), `donor_cpf` e `donor_email` parciais `WHERE anonymized_at IS NULL` (busca por pessoa faz seq scan); redundantes `agendamentos(created_at)`, `email_outbox(to_email, created_at)`.
- `audit_log.action` CHECK recriado a cada feature (DROP/ADD com varredura) → candidato a tabela de lookup.
- `captacao_campanhas` larga (~45 col.): endereço duplicado com parceiro; ganho só de coesão (sempre lida inteira) → **baixa prioridade**.
- FKs ausentes intencionais (auditoria — manter); `agenda/campanha.unit_id/service_id` podem ganhar FK RESTRICT depois que a chamada deixar de fazer cascade.

### D. Resultado da fase 0 no banco local (sga-postgres, criado pela imagem com `db push`) — 2026-12-01
Rodado com `npm run db:diagnostico` (somente leitura):
- **Nenhum** dos 8 índices parciais esperados existe; **nenhum** dos 8 triggers; **zero** CHECKs e zero funções.
- Mesmo assim `_prisma_migrations` registra 20260818…20261108 como aplicadas e 20261109 (campanhas) como revertida duas
  vezes: o histórico de migrations **não reflete** o banco (o push recriou/alterou o schema depois).
- Junções sem duplicatas; sem órfãos em `services.unit_id`, agendas e campanhas; `tickets.status` usa `perdida`
  (nenhum `perdido`); `rooms.room_type` só tem `desk/office/med` (seed), divergindo do front (`guiche/sala/consultorio`).
- Agendamentos só `GLOBAL`; agendas sem texto de consentimento legado; `captacao_consent_versions` vazia.

**Antes da fase 1 em homolog/prod:** rodar `npm run db:diagnostico` com o `DATABASE_URL` de cada ambiente e anexar a
saída ao PR da fase 1 (decide se há duplicatas a limpar antes dos índices únicos).

## Plano em fases (cada fase = PR/ciclo próprio, expand → contract)

### Fase 0 — Diagnóstico do banco real (somente leitura)
- Em cópia de prod/homolog: `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` + consultar `pg_indexes`, `pg_constraint`, `pg_trigger` para saber quais índices parciais/CHECKs/triggers **existem hoje**.
- Contar duplicatas nas 4 junções e em `workflow_steps(workflow_id, step_order)`; contar `tickets.status` distintos e `rooms.room_type` distintos.
- Validar prova legada: todo `(agenda, consent_version, kind)` e todo `consent_notice_sha256` de agendamento AGENDA casa com `captacao_consent_versions`.
- Resultado decide se a Fase 1 precisa **recriar** índices perdidos com urgência.

### Fase 1 — Trocar `db push` por migrations versionadas (prioridade máxima)
- Ligar `previewFeatures = ["partialIndexes"]` e declarar no schema todos os índices parciais (para o diff do Prisma não dropá-los).
- Gerar **baseline** `0_baseline` = estado real de prod (schema + CHECKs + funções/triggers + índices parciais), idempotente; mover migrations antigas para `prisma/migrations_archive/` (ajustar caminhos em `captacaoMigrations.test.ts`, `Room.sql.test.ts`, `AnalyticsModel.test.ts`).
- Prod/homolog: `prisma migrate resolve --applied 0_baseline` (uma vez, documentado).
- `Dockerfile`: `prisma migrate deploy && node dist/index.js` com a mesma versão do package.json; README/`docs/captacao.md` sem passo manual.
- Estender `captacaoReadiness.ts` para checar também índices parciais e CHECKs críticos.
- Teste de migração em Postgres real (container no CI): `migrate deploy` em banco vazio + `migrate diff` vazio contra o schema.
- Recriar imediatamente índices parciais ausentes (se Fase 0 mostrar perda), com `CREATE UNIQUE INDEX CONCURRENTLY` após limpar violações.

### Fase 2 — Integridade da chamada
- `onDelete: Restrict` em `tickets → units/services` (e `workflow_steps → services`); exclusão de unidade/serviço passa a soft-delete (`isActive=false`) ou 409 quando há histórico. Ajustar `admin.ts:78-83,159-164`, `Unit.ts:28`, `Service.ts:29` + front (mensagem).
- Dedupe + `@@unique` nas 4 junções e em `workflow_steps(workflow_id, step_order)`; `setRooms`/`POST /rooms/:id/services` em transação com dedupe do input.
- FK nullable `services.unit_id → units` (SetNull/Restrict); FK `captacao_agendas/campanhas.unit_id/service_id` RESTRICT (NOT VALID → VALIDATE).
- `VALIDATE CONSTRAINT captacao_agendamentos_consent_source_check`; default `consent_source` → `'GLOBAL'`.

### Fase 3 — Performance (índices)
- Criar (CONCURRENTLY, migration sem transação): os 4 índices de `tickets` acima; `captacao_agendamentos(slot_date, slot_start, id)`; parciais `donor_cpf`/`donor_email WHERE anonymized_at IS NULL`.
- Remover redundantes listados (após `pg_stat_user_indexes` em prod confirmar `idx_scan` ~0).
- `CaptacaoAgendaModel.findAll/findById/findBySlug` com `select` explícito (sem os TEXT legados).

### Fase 4 — Limpeza de legado (expand/contract)
- Congelar `captacao_consent_versions`: triggers anti DELETE/TRUNCATE, FK → RESTRICT; copiar textos vigentes faltantes. Reescrever `captacaoConsentReport.ts` para ler dessa tabela.
- Dropar `captacao_agendas.privacy_notice/consent_version/health_consent_text/guardian_consent_text`.
- Dropar trigger `captacao_regras_fill_interval`, recriar `capacity_check` sem a coluna, dropar `captacao_agendas.slot_interval_minutes`.
- Dropar `display_settings.priority_text_1..4/priority_emoji_1..4` (back `admin.ts:454-521` + front `AdminDisplayPanels.tsx`), `tickets.rating`.
- `calledRooms` → derivar de `ticket_events` (`event_type='called'`, novo índice `ticket_events(room_id, event_type, occurred_at)`), depois dropar a coluna. Corrige também o caso `callNext`.
- Cada drop: release N para de ler/escrever → release N+1 dropa (prod nunca quebra no meio).

### Fase 5 — Normalização (maior risco, opcional por item)
- Domínios: CHECK para `tickets.status` (migrar `perdido`→`perdida`), `rooms.room_type` (unificar valores do seed), `display_settings.media_type`; constante central `TICKET_STATUSES` no domínio.
- FK `tickets.priority_type → priority_types.code` (ON UPDATE CASCADE, RESTRICT delete) e `service_priority_types` N:N no lugar de `Service.priorityCriteria` CSV.
- `audit_log.action` → tabela `captacao_audit_actions` com FK (fim do DROP/ADD de CHECK por feature).
- Padronizar chamada para `created_at/updated_at timestamptz(3)` via `@map` + `ALTER COLUMN TYPE timestamptz USING … AT TIME ZONE 'UTC'` (remove os `AT TIME ZONE` do `AnalyticsModel.ts`). Fazer tabela a tabela; `tickets` em janela de manutenção (rewrite).
- Campanha: extrair endereço/metas/marketing — **só se** houver necessidade funcional (baixo ganho hoje).

## Arquivos críticos
- `SGABack/prisma/schema.prisma`, `SGABack/prisma/migrations/*`, `SGABack/Dockerfile`, `SGABack/package.json`, `SGABack/README.md`, `SGABack/docs/captacao.md`
- `SGABack/src/modules/captacao/application/captacaoReadiness.ts`, `.../infra/captacaoMigrations.test.ts`, `.../application/captacaoConsentReport.ts`, `.../infra/CaptacaoAgenda.ts`
- `SGABack/src/modules/chamada/http/routes/admin.ts`, `.../controllers/OperatorController.ts`, `.../controllers/DisplayController.ts`, `.../infra/Service.ts`, `.../infra/Unit.ts`, `.../infra/AnalyticsModel.ts`
- `SGAFront/src/components/admin/AdminDisplayPanels.tsx`, `AdminRooms.tsx`
- `.github/workflows/docker.yml` (job de migração em Postgres real)

## Verificação (por fase)
- `npm test`, `tsc --noEmit`, lint e build no SGABack (e SGAFront quando tocado) — sem gate de cobertura.
- Novo teste CI com Postgres real: `prisma migrate deploy` em banco vazio → `prisma migrate diff` contra o schema retorna vazio; checa presença dos índices parciais/CHECKs/triggers.
- Em homolog: aplicar `migrate resolve` + `migrate deploy`, subir a API, conferir log do readiness sem `CRITICAL`, fluxo de senha (totem → chamar → finalizar), display, e agendamento público (criar/confirmar/cancelar/check-in).
- Fase 3: `EXPLAIN ANALYZE` das queries de fila, display e busca por pessoa antes/depois.

## Fase 1 — entregue (branch `db/fase-1-migrations`)

**O que mudou**
- `prisma/migrations/` passou a ser versionado (estava no `.gitignore`: as migrations nunca chegavam ao CI/imagem).
- Histórico movido para `prisma/migrations_archive/` (só leitura; testes estáticos continuam lendo de lá).
- `0_baseline` (gerado por `prisma migrate diff --from-empty`) + `20261201000001_restaura_integridade` (gerada do delta
  de catálogo entre "só push" e "todas as migrations": 45 CHECKs, 8 funções com `search_path` fixo, 8 triggers,
  8 índices parciais, seeds `captacao_global_consent_head(1)` e prioridade `scheduled`; transacional, `lock_timeout` 15s).
- `schema.prisma` declara os 8 índices parciais (`previewFeatures = ["partialIndexes"]`): `migrate diff` sem drift.
- Boot: `node scripts/db-migrate.mjs` (advisory lock; banco legado = `db push` uma última vez sem os índices parciais +
  `migrate resolve --applied 0_baseline` + `migrate deploy`; banco novo = `migrate deploy`; aborta com instrução se houver
  migration com falha pendente). Prisma CLI virou dependência de produção (sem `npx -y` no boot).
- Prontidão (`captacaoReadiness.ts`, `npm run db:verify`): compara a definição EXATA de cada trigger/índice
  (`src/platform/db/expectedDbObjects.ts`), acusa ausente/divergente/desabilitado e CHECK `NOT VALID`.
- CI: job `migrations` (Postgres 16 de serviço; banco novo e legado; idempotência; `migrate diff --exit-code`;
  `db:verify`); a imagem só é publicada se ele passar, com tag `latest` e `${{ github.sha }}`.

**Validado localmente:** banco novo, clone do banco local (legado, 2095 tickets preservados), banco com duplicatas e
CHECK violado (deploy não cai; prontidão acusa), trigger desabilitado (acusado), migration com falha (aborta), e a imagem
Docker real contra banco novo e legado.

### Runbook do primeiro deploy

**Homolog** (schema de `homologacao` = baseline; só os índices parciais mudam):
1. `pg_dump` de homolog → restaurar num Postgres 16 local. No clone: `SELECT migration_name, finished_at, rolled_back_at
   FROM _prisma_migrations;` (falha pendente → `prisma migrate resolve --rolled-back <nome>`), `npm run db:diagnostico`,
   `npm run db:migrate` 2x, `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`,
   `npm run db:verify`.
2. CI verde (quality + migrations + docker) no SHA.
3. `pg_dump` de homolog; conferir `pg_stat_activity` (nenhuma sessão `idle in transaction` em `captacao_*`).
4. `docker compose pull && up -d`; `docker logs -f`: esperado "banco legado (db push)", push sem mudança destrutiva,
   resolve, deploy da `20261201000001`. Depois `db:verify` (ou o log `[captacao] CRITICAL` do boot).
5. Falha na `20261201000001` (ex.: `lock_timeout`): nada muda no banco (transação). `docker compose run --rm
   --entrypoint sh api -c "npx --no-install prisma migrate resolve --rolled-back 20261201000001_restaura_integridade"`,
   corrigir a causa, subir de novo.
6. **Rollback = restaurar o dump.** Voltar só a imagem antiga NÃO basta: o `db push` dela apaga os índices parciais e o
   deploy seguinte não os recria (a migration já consta como aplicada) — a prontidão acusa; recriar com o bloco de
   índices da `20261201000001` via `psql`.

**Produção — BLOQUEADOR (já existia antes desta fase):** o banco de prod está no schema de `origin/main` (15 models;
`rooms.operator_id/operator_name` ainda existem). O push legado recusa dropar essas colunas (boot em loop) e, se forçado
com `--accept-data-loss`, perderia a ocupação atual (a migration `20260922000001` fazia o backfill em
`room_occupancies` antes do DROP). Antes de trocar a imagem em prod:
1. Clone do dump de prod; descobrir a última migration arquivada aplicada (colunas de `rooms`, existência de
   `room_occupancies`, `system_settings`, `ticket_events`, `captacao_*`).
2. No clone: aplicar com `psql -v ON_ERROR_STOP=1` as migrations de `prisma/migrations_archive/` que faltam, em ordem;
   depois o fluxo novo (`db:migrate` 2x, `migrate diff --exit-code`, `db:verify`); comparar contagens de `rooms` e
   `room_occupancies`.
3. Janela de manutenção: dump, parar a API, repetir o passo 2 em prod, subir a imagem nova, seguir 4–6 de homolog.

### Pendências apontadas nas revisões (para as próximas fases)
- **Segurança (fase 2):** role de migração separada da role da aplicação (`MIGRATION_DATABASE_URL`); a de runtime só com
  DML e `REVOKE UPDATE, DELETE, TRUNCATE` nas tabelas de consentimento — hoje a mesma role é dona das tabelas e poderia
  desabilitar os triggers.
- **Integridade (fase 2):** se a prontidão acusar índice único ausente por duplicata, migration de limpeza + criação sem
  tolerância; alerta monitorado (não só log).
- **Release:** `USER node` no Dockerfile; `permissions: contents: read` e actions fixadas por SHA nos workflows.

## Fase 2 — entregue (branch `db/fase-2-integridade`, back e front)

- Migration `20261202000001_integridade_chamada` (transacional, `lock_timeout`, idempotente):
  - `tickets -> units/services` e `workflow_steps -> services`: CASCADE -> **RESTRICT** (histórico nunca apagado em cascata);
  - FKs novas RESTRICT: `services.unit_id`, `captacao_agendas.unit_id/service_id`, `captacao_campanhas.unit_id/service_id`
    (`NOT VALID` + `VALIDATE` tolerante: órfão antigo fica `NOT VALID` e aparece em `npm run db:diagnostico`);
  - duplicatas removidas e UNIQUE em `service_rooms`, `workflow_step_rooms`, `display_panel_services`, `display_panel_rooms`;
  - UNIQUE `workflow_steps(workflow_id, step_order)` tolerante (renumerar mudaria `current_step` de senhas em andamento);
  - `captacao_agendamentos.consent_source` default `GLOBAL`.
- API: `DELETE /api/admin/units/:id` e `/services/:id` respondem **409 `IN_USE`** quando há vínculo (orienta desativar);
  `POST /rooms/:id/services` e `/services/:id/rooms` validam lista, deduplicam e gravam em transação; workflow com
  `step_order` repetido -> 400 `DUPLICATE_STEP_ORDER`; salas repetidas na etapa gravadas uma vez.
- Front: unidades/serviços mostram a mensagem do 409 (antes o erro era engolido) e botões de excluir com nome acessível.
- `prisma/legacy-baseline.prisma`: snapshot do schema do `0_baseline`. A conversão de banco legado faz o push desse
  snapshot (não do schema atual): UNIQUEs/FKs das fases seguintes vêm das migrations, com limpeza e tolerância. O CI
  confere que o snapshot gera exatamente o `0_baseline`.
- Validado em Postgres real: banco novo, clone legado (2095 tickets preservados), clone com duplicatas e órfão (deploy
  não cai; duplicatas removidas; FK órfã `NOT VALID`), e exclusão real de unidade/serviço com histórico -> `P2003`.

## Fase 3 — entregue (branch `db/fase-3-indices`)

- Migration `20261203000001_indices_desempenho` (transacional, `lock_timeout`, sem `CONCURRENTLY` — o Prisma roda o
  arquivo como script único; no deploy a API está parada):
  - novos: `tickets(status, service_id, createdAt)`, `tickets(service_id, createdAt)`, `tickets(room_id, status, createdAt)`,
    `tickets(room_id, called_at DESC)`, `captacao_agendamentos(slot_date, slot_start, id)` e parciais
    `donor_cpf` / `donor_email WHERE anonymized_at IS NULL`;
  - removidos só os estruturalmente redundantes (prefixo de outro índice/UNIQUE): `tickets_service_id_idx`,
    `tickets_unit_id_idx`, `tickets_status_idx`, `room_occupancies_room_id_idx` e o 1º índice das 4 junções.
- **Não removidos (dependem de uso real):** `captacao_agendamentos(created_at)` e `captacao_email_outbox(to_email,
  created_at)`. Antes de remover: `npm run db:diagnostico` em produção (seção "Uso dos índices") com `idx_scan` ~0
  depois de um período representativo.
- Ganho de desempenho **não medido**: o banco local tem pouco volume (o planejador ainda escolhe outros índices). Medir
  com `EXPLAIN (ANALYZE, BUFFERS)` da fila/display/busca por pessoa num clone de produção.
- O `select` explícito em `CaptacaoAgendaModel` (sem os TEXT legados) saiu do escopo: a fase 4 remove essas colunas.

## Fase 4 — entregue (branch `db/fase-4-legado`, back e front)

- Migration `20261204000001_limpeza_legado` (transacional, `lock_timeout`, idempotente):
  1. copia para `captacao_consent_versions` os textos de consentimento que ainda vivem nas colunas da agenda. Versão já
     gravada com texto **diferente** não é sobrescrita: o texto atual entra como `<versão>-pre-drop` e a migration emite
     `WARNING` (conciliar com o jurídico). `created_at` das linhas reconstruídas = data da migration;
  2. congela a prova: triggers anti DELETE/TRUNCATE e FK da agenda `CASCADE → RESTRICT` (agenda com prova só pode ser
     inativada);
  3. remove o trigger-ponte `captacao_regras_fill_interval` e recria `captacao_agendas_capacity_check` sem
     `slot_interval_minutes` (o `DROP COLUMN` apagaria a CHECK em silêncio);
  4. `DROP COLUMN`: `captacao_agendas` (`privacy_notice`, `consent_version`, `health_consent_text`,
     `guardian_consent_text`, `slot_interval_minutes`), `display_settings` (`priority_text_1..4`, `priority_emoji_1..4`),
     `tickets` (`rating`, `called_rooms`).
- `called_rooms` foi substituída pela linha do tempo `ticket_events` (`called`/`recalled` + `room_id`) no Display —
  inclui chamadas de `callNext`, que a coluna nunca registrou.
- `captacaoConsentReport` agora lê a prova congelada e conta aceites por sha256 (`consent_source = 'AGENDA'`), nunca o
  total da agenda.
- **Antes do deploy em homologação/produção (obrigatório):** a imagem antiga lê as colunas removidas; o rollback é
  restaurar o dump. Conciliar na cópia do banco:
  - `SELECT count(*) FROM captacao_agendas WHERE coalesce(trim(privacy_notice),'') <> '' AND NOT EXISTS (SELECT 1 FROM captacao_consent_versions v WHERE v.agenda_id = captacao_agendas.id AND v.kind='PRIVACY')`
    (textos que serão copiados);
  - todo `consent_notice_sha256` de agendamento `AGENDA` casa com `captacao_consent_versions.notice_sha256`
    (`npm run captacao:consent-report` lista o que não casa com aceites = 0).
  Registrar data e evidência do deploy aqui.
- Validado em Postgres real: banco novo, banco legado, divergência de texto (`-pre-drop`) e `db:verify`.

## Fase 5 — entregue em parte (branch `db/fase-5-normalizacao`)

Entregue (migration `20261205000001_normalizacao_dominios`, transacional, idempotente, `lock_timeout`):
- **Domínios fechados** por CHECK (NOT VALID + VALIDATE tolerante), com a fonte única em
  `src/modules/chamada/domain/domains.ts` (o teste de migrations compara as duas pontas):
  `tickets.status` (`waiting, called, in_service, paused, finished, cancelled, absent, perdida, unfit`; `perdido` legado
  migrado para `perdida`), `rooms.room_type` (`guiche, sala, consultorio`; `desk/office/med` do seed antigo convertidos;
  valor desconhecido vira `sala` com WARNING, porque uma CHECK NOT VALID ainda bloquearia qualquer UPDATE da linha) e
  `display_settings.media_type` (`youtube, video, mixed`; desconhecido vira `youtube` com WARNING).
  A API passa a responder 400 (`room_type` / `INVALID_MEDIA_TYPE`) em vez de gravar valor fora do domínio.
- **FK `tickets.priority_type → priority_types.code`** (UPDATE CASCADE, DELETE RESTRICT, NOT VALID: histórico com código
  órfão é tolerado). `DELETE /admin/priority-types/:id` com senhas usando o tipo responde `409 IN_USE` (desativar).
- **Lookup `captacao_audit_actions`** + FK de `captacao_audit_log.action` no lugar da CHECK recriada a cada feature: ação
  nova = `INSERT` na tabela em migration nova (sem varrer o log). `AUDIT_ACTIONS` continua sendo a lista do código e o teste
  a compara com a tabela semeada.
- Seed (`prisma/seed.ts`) passa a usar `guiche/sala/consultorio`.

Atenção no deploy: se a migration emitir `WARNING ... ficou NOT VALID`, existem linhas antigas fora do domínio (status
desconhecido em `tickets`, `priority_type` sem cadastro). A constraint já vale para linhas novas; um UPDATE em linha
antiga violadora é recusado até corrigir o dado. Conferir antes: `SELECT DISTINCT status FROM tickets`,
`SELECT DISTINCT priority_type FROM tickets WHERE priority_type NOT IN (SELECT code FROM priority_types)`.

**Adiado (decisão consciente, ainda não executado):**
- `service_priority_types` N:N no lugar de `Service.priorityCriteria` (CSV): exige mudar Totem/AdminServices e um período
  de escrita dupla (expand/contract); sem ganho de integridade urgente.
- Padronização `created_at/updated_at timestamptz(3)` das tabelas da chamada e remoção dos `AT TIME ZONE` do
  `AnalyticsModel`: reescreve `tickets` e muda a semântica de toda query SQL crua com datas; deve ser feita tabela a tabela,
  em janela de manutenção, com auditoria de cada `$queryRaw`.
- Split de `captacao_campanhas`: sem necessidade funcional (baixo ganho).

Operação da migration 20261205: o `ADD CONSTRAINT`/`VALIDATE` em `tickets` varre a tabela dentro da transação única do
Prisma (lock até o COMMIT; o `lock_timeout` só limita a espera pelo lock). Conferir `SELECT count(*) FROM tickets` e aplicar
em janela de baixo tráfego; se a tabela for grande, separar os VALIDATEs em migration própria.
