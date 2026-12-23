# Módulo Captação: decisões registradas

Decisões do controlador (instituição) que definem o comportamento do módulo. Variáveis de ambiente
estão em `.env.example`.

## Multiempresa (escopo por empresa operadora)

Tudo da Captação pertence a UMA empresa operadora (`empresa_operadora_id`, `db()` escopado). Agendas, campanhas, agendamentos, doadores,
parceiros, tipos de ação, página de agendamento, consentimento global, outbox de e-mail e auditoria são por empresa; id de outra empresa
responde 404 e referência de outra empresa no corpo (unidade, serviço, tipo de ação...) responde erro de validação. O slug da agenda e da
campanha é único DENTRO da empresa. Consentimento, página, tipos de ação e parceiros nascem sob demanda com defaults para cada empresa nova.
Caches em memória (disponibilidade, consentimento) são chaveados pela empresa. Jobs (outbox de e-mail, retenção/anonimização/expiração)
rodam uma empresa por vez (`forEachEmpresa`); a falha de uma não afeta as outras. Scripts `captacao:consent-seed` e `captacao:consent-report`
aceitam `--empresa <slug>` (padrão `padrao`): o seed do consentimento é uma vez por empresa.

### URLs públicas (mudança de contrato)

A empresa vem do recurso, nunca de um id numérico do cliente. Tudo sob `/api/public/captacao/e/:empresa/...` (slug da empresa):
`agendas`, `agendas/:slug`, `agendas/:slug/disponibilidade`, `POST agendas/:slug/agendamentos`, `pagina`, `filtros`, `convite/:slug`,
`doadores/codigo|verificar|excluir`. As URLs antigas sem empresa para esses recursos respondem 404. Links JÁ EMITIDOS continuam valendo sem
a empresa: `/agendamentos/:token/...` e `/convite-curto/:code` resolvem a empresa pelo próprio registro (também aceitos sob `/e/:empresa/`).
`GET /convite-curto/:code` agora devolve `{ empresa, slug, token }` (o site monta as demais URLs com `empresa`).
Empresa inexistente, inativa ou recurso inexistente: 404 sem distinguir os casos; slug de uma empresa com token/código de outra: 422 `TENANT_MISMATCH`.
O token do agendamento continua redigido nos logs também sob `/e/:empresa/`.

## Perfis e permissões: gestão e atendimento

O acesso vem das permissões do catálogo (`src/modules/captacao/domain/permissions.ts`) no `AuthContext` (barramento: links da aplicação
mapeados para permissões; local: concedidas na empresa), via `authMiddleware` + `requirePermission`/`requireAnyPermission`
(`src/modules/captacao/http/middleware/guards.ts` e `http/routes/captacaoAdmin.ts`). O nível `c.get("captacaoLevel")` (`"gestao"` | `"atendimento"`)
é derivado das permissões. Fail-closed (sem contexto 401, sem permissão 403, fonte de permissões fora 503). A matriz rota x permissão
(`captacaoAdmin.permissions.test.ts`) falha se uma rota não tiver permissão mapeada.

| Permissão | O que alcança |
|---|---|
| `captacao.atendimento` | SOMENTE: `GET /agendamentos`, `POST /agendamentos/dia/busca`, `PATCH /agendamentos/:id/status` |
| `captacao.agendas.gerir` | agendas, regras, bloqueios, questionário, preview |
| `captacao.agendamentos.ler` / `.gerir` | listas e calendário / detalhe, cancelar, anonimizar, busca por titular, reenviar e-mail |
| `captacao.doadores.gerir` | busca e exclusão do cadastro de doador |
| `captacao.campanhas.gerir`, `.parceiros.gerir`, `.tiposacao.gerir`, `.pagina.gerir` | o respectivo recurso |
| `sistema.consentimento.gerir` | SOMENTE `consent-config` (administrador) |

Qualquer `.gerir` implica `captacao.atendimento`; `agendamentos.gerir` implica `.ler`. Modo barramento: `/captacao` (alias `/capitacao`),
`/admin`, `/administrador` mapeiam para gestão; `/captacao/atendimento` para o atendimento.

O atendimento nunca alcança agendas, regras, bloqueios, questionário, preview, `GET /agendas/:id/agendamentos`,
detalhe `GET /agendamentos/:id`, busca por titular `POST /agendamentos/busca`, cancelar, cancelar-mesmo-ip,
`DELETE` (anonimizar) nem `emails/:id/reenviar` (403). Rota nova nasce só-gestão (a allowlist do atendimento
é a única exceção).

**Escopo da gestão: todo gestor vê tudo.** O perfil de gestão vê e gerencia **todas** as agendas e
agendamentos de **todas** as unidades, inclusive dados pessoais (nome, e-mail, telefone, CPF no detalhe) e
respostas de triagem (saúde). **Não há** escopo por unidade: o `unitId` da agenda é só classificação.
**O controlador deve aceitar formalmente** que o perfil de gestão acessa PII de todas as unidades (registrar
o aceite). A mitigação é a trilha de auditoria (`captacao_audit_log`, só ids). Para restringir por unidade,
é preciso antes um requisito novo de escopo no sistema de autorização externo.

## Lista do dia e check-in (atendimento)

- **Dia atual**: para o nível atendimento, `date` (GET e POST) só pode ser hoje em America/Sao_Paulo (omitido =
  hoje); outro valor => `403 ATTENDANCE_DAY_ONLY`. A gestão consulta qualquer data.
- **Campos** (`AdminDayAppointmentItem`, minimização): `id`, `agendaId`, `slotStart`, `slotDate`, `status`,
  `donorName`, `donorCpf` (mascarado), `createdAt`, `confirmExpiresAt`, `confirmedAt`, `cancelledAt`,
  `anonymized`, `agendaName`, `agendaTimezone`, `unitId`, `serviceId`. **Sem `donorEmail` nem `donorPhone`**
  (nem lidos do banco). A busca por e-mail casa no servidor, sem devolver o e-mail. A lista por agenda
  (gestão) e o detalhe não mudam.
- **Retenção**: os dados pessoais seguem a retenção de 90 dias após o horário (`CAPTACAO_RETENTION_DAYS`);
  depois, anonimização automática.
- **Nome na senha do check-in**: `tickets.customer_name` (cópia do nome do doador) é zerado em duas situações,
  mantendo o vínculo `ticket_id`: (1) na mesma transação da anonimização (job de retenção, eliminação pelo
  titular e anonimização pela gestão); (2) pelo job diário, para senhas ligadas a agendamento com mais de
  `CAPTACAO_TICKET_NAME_RETENTION_DAYS` dias (padrão 1; só tickets presentes em `captacao_agendamentos.ticket_id`).
- **Check-in** (`PATCH /agendamentos/:id/status`): atendimento só marca `COMPARECEU`/`FALTOU` a partir de
  `AGENDADO` e só se `slotDate` é hoje no fuso da agenda (senão `409 OUTSIDE_ATTENDANCE_DAY`; já marcado ou
  outro status: `409 INVALID_TRANSITION`). Gestão corrige qualquer data e reverte a presença. `COMPARECEU` também emite a
  senha prioritária (ver a seção abaixo).

## Check-in gera a senha prioritária "Agendado"

`PATCH /agendamentos/:id/status` com `COMPARECEU` (com mudança efetiva de status) emite a senha do doador na fila,
na **mesma transação** do update de status e da auditoria.

- **Senha**: ticket `isPriority=true`, `priorityType="scheduled"` (tipo do sistema "Agendado", 📅), no
  **serviço e unidade da própria agenda** (`serviceId`/`unitId`). Numeração compartilhada com o totem
  (`prefixo + contagem do dia + P`, ex.: `D007P`), agora **atômica**: `TicketService.createTicket` toma
  `pg_advisory_xact_lock(serviço, dia)` antes de contar (vale também para o totem/`POST /api/tickets`). Mesma regra de fila de
  hoje: todo prioritário é igual, por ordem de chegada (`getNextTicket` não mudou).
- **Vínculo e idempotência**: `captacao_agendamentos.ticket_id` (índice único parcial, sem FK rígida). Se o agendamento já
  tem `ticket_id` (ex.: gestão `COMPARECEU -> FALTOU -> COMPARECEU`), a senha existente é devolvida e **nada** é criado. Se a
  senha vinculada foi apagada, emite uma nova e regrava o vínculo.
- **Falhas**: serviço da agenda inexistente ou inativo => `409 TICKET_SERVICE_UNAVAILABLE` e o check-in **não** é gravado
  (rollback). `FALTOU` nunca gera senha. `COMPARECEU -> FALTOU` (gestão) **não** apaga nem cancela a senha emitida.
- **Pós-commit** (best-effort, nunca falha o check-in): evento `created` do histórico e broadcast `ticket_created`.
- **Resposta**: `{ id, status, ticket?: { id, ticketNumber, isPriority, priorityType, serviceName } }` (`ticket` só em
  `COMPARECEU`). Schemas `AttendanceResultSchema`/`AttendanceTicketSchema` em `src/modules/captacao/domain/captacao.ts`.
- **Auditoria**: `SET_ATTENDANCE` ganha `details = { ticketId }` (só o id; sem nome nem outro dado pessoal).
- **RBAC**: inalterado. Atendimento: só hoje (fuso da agenda) e só de `AGENDADO`; gestão: qualquer data e reverte.
- **Tipo do sistema**: `scheduled` não pode ser excluído, desativado nem ter o `code` alterado em Admin > Prioridades
  (`409 PRIORITY_TYPE_PROTECTED`). Criado pela migration e pelo `prisma/seed.ts`.

### Pré-requisito: salas/workflow do serviço da agenda

A senha só aparece para um operador se o serviço da agenda tiver **salas vinculadas** (`service_rooms`) e, se houver, o
**workflow ativo** com as etapas/salas configuradas. Sem isso o ticket existe (o check-in funciona e o código é
impresso), mas nenhuma sala o enxerga na fila. O check-in **não** valida isso (apenas serviço existente e ativo).

### Nome completo na senha (LGPD): onde `customerName` aparece

A senha leva o **nome completo** do doador em `customerName` (decisão do controlador). Ele é exposto em:

- **Público, sem autenticação**: `GET /api/display/:panelId?` (`DisplayController.ts`, `mapTicket`, campo `customer_name`
  de `currentCall`, `lastCalls` e `nextCalls`): o painel/TV exibe o nome completo de quem foi chamado e dos próximos.
- **Autenticado**: telas do operador (`OperatorController`, `customer_name`), histórico admin (`AdminController`, `GET /api/admin/tickets`)
  e analytics (`AnalyticsController`, `no-store`). O WebSocket entrega o ticket completo (com `customerName`) só a sockets autenticados;
  anônimos recebem a versão reduzida (`toPublicMessage`).
- **Não exposto**: `GET /api/tickets/:id` (acompanhamento público) omite `customerName`; evento de histórico e auditoria não levam nome.
- Retenção: o `customerName` fica no ticket (fora da anonimização da Captação, que age em `captacao_agendamentos`).
  O aviso de privacidade da agenda deve citar o uso do nome na chamada de senha.

### Ordem de deploy (migration `20261106000001_captacao_checkin_senha`)

1. **Aplicar a migration ANTES do código novo** (`psql -f prisma/migrations/20261106000001_captacao_checkin_senha/migration.sql`).
   Aditiva e idempotente: `INSERT ... ON CONFLICT (code) DO NOTHING` do tipo `scheduled`, `ADD COLUMN IF NOT EXISTS ticket_id`
   e índice único parcial (`prisma db push` cria a coluna, mas **não** o índice parcial). O código antigo ignora a coluna.
2. Deploy do código. Sem a migration o check-in com `COMPARECEU` falha (coluna `ticket_id` ausente).
3. Conferir que o serviço de cada agenda tem salas/workflow (pré-requisito acima).

## Calendário de agendamentos (só Gestão)

Dois `GET` somente-leitura para a visão Dia/Semana/Mês, montados antes de `/agendamentos/:id` e **fora** da allowlist do
atendimento (atendimento recebe 403; o service também recusa o nível atendimento). Mesmas proteções do "Agendados do dia":
sem e-mail/telefone, CPF mascarado, auditoria `LIST_APPOINTMENTS` só com ids. Query `.strict()` (parâmetro desconhecido => 400),
`from`/`to` obrigatórios (`AAAA-MM-DD`, `from <= to`), `unitId`/`serviceId` opcionais (pela agenda). Erros: 400 `VALIDATION_ERROR`
com `fields`, 403 sem perfil de gestão.

- `GET /api/admin/captacao/agendamentos/calendario/resumo?from&to&unitId&serviceId` (intervalo máx. 42 dias):
  `{ from, to, days: [{ date, total, counts: { AGENDADO?, COMPARECEU?, FALTOU?, CANCELADO?, PENDENTE_CONFIRMACAO?, EXPIRADO? } }] }`,
  por `slotDate` (dia local da agenda), ordenado por data, dias sem agendamento omitidos. Pendente vencido conta como `EXPIRADO`.
- `GET /api/admin/captacao/agendamentos/calendario/itens?from&to&unitId&serviceId&status` (intervalo máx. 8 dias):
  `{ from, to, items: AdminDayAppointmentItem[], truncated }`, ordenado por `slotStart,id`, no máximo 1000 itens
  (`truncated=true` se houver mais). Itens com o mesmo shape da lista do dia.

Schemas/tipos em `src/modules/captacao/domain/captacao.ts`: `AdminCalendarSummaryQuerySchema`, `AdminCalendarItemsQuerySchema`,
`AdminCalendarSummaryResponse`, `AdminCalendarItemsResponse`, `CALENDAR_*`.

## Auditoria

Toda leitura/ação grava em `captacao_audit_log` (só ids, nunca nome, e-mail, CPF ou termo buscado):
`LIST_APPOINTMENTS` (lista do dia sem busca e por agenda), `PERSON_SEARCH` (qualquer busca: nome, CPF ou
e-mail, em `dia/busca` e em `agendamentos/busca`), `VIEW_APPOINTMENT`, `CANCEL_APPOINTMENT`,
`BULK_CANCEL_BY_IP`, `SET_ATTENDANCE`, `RESEND_EMAIL`, `ANONYMIZE_APPOINTMENT`, `UPDATE_GLOBAL_CONSENT` (consentimento
global; `details` com versões e sha256, nunca o texto), `UPDATE_DELIVERY_POLICY` (mudança da política de e-mail da agenda;
`details` = `{from, to, pendingConfirmations}`, só modos e contagem). `SET_ATTENDANCE` grava
`agendaId` e roda na mesma transação do update de status (sem presença sem trilha). Falha de auditoria
propaga (fail-closed).

## Política de e-mail do doador por agenda

Cada agenda tem duas colunas tipadas (`captacao_agendas`, **não** ficam em `requiredFields`), com CHECKs no banco:

- `donorEmailMode`: `REQUIRED` (padrão) | `OPTIONAL` | `OFF` (o e-mail nem é pedido: a chave `donor.email` é rejeitada).
- `confirmationMode`: `EMAIL_CONFIRM` (padrão; double opt-in) | `NOTIFY_ONLY` (nasce `AGENDADO`; o e-mail só avisa).

Agendas existentes ficam em `REQUIRED` + `EMAIL_CONFIRM` (DEFAULT da migration): **comportamento idêntico ao anterior**.

### Combinações e regras de validação

| donorEmailMode | confirmationMode | Válida? |
|---|---|---|
| REQUIRED | EMAIL_CONFIRM | sim (padrão) |
| REQUIRED | NOTIFY_ONLY | sim |
| OPTIONAL | NOTIFY_ONLY | sim (CPF `REQUIRED`) |
| OFF | NOTIFY_ONLY | sim (CPF `REQUIRED`) |
| OPTIONAL | EMAIL_CONFIRM | não: `400` em `fields.confirmationMode` |
| OFF | EMAIL_CONFIRM | normalizada pelo admin para `OFF` + `NOTIFY_ONLY` (CHECK no banco barra a combinação) |

- `EMAIL_CONFIRM` exige e-mail `REQUIRED`. Com e-mail `OPTIONAL` ou `OFF` o **estado final** da agenda exige
  `requiredFields.cpf = REQUIRED` (a identidade do doador é o CPF): erro `400` em `fields["requiredFields.cpf"]`
  na criação, na atualização e na ativação (`assertAgendaFinalState`, estado final = patch sobre o atual).
- A lógica fica num módulo de domínio puro, `src/modules/captacao/domain/captacaoDelivery.ts` (`agendaDeliveryPolicy` com default
  seguro, `deliveryPolicyError`, `resolveBooking`): o booking não espalha `if` por modo.
- Mudar a política é auditado (`UPDATE_DELIVERY_POLICY`). A resposta do `PUT /agendas/:id` traz
  `deliveryPolicyChange: { from, to, pendingConfirmations }` (só quando a política mudou). Pedidos
  `PENDENTE_CONFIRMACAO` já criados **continuam válidos** (confirmar e cancelar olham o status da linha, não a política).

### Matriz de comportamento do `POST /agendas/:slug/agendamentos`

| Modo | Status inicial | Primeiro e-mail | SMTP/links/tetos | CAPTCHA | `manageToken` na resposta | Duplicidade (mesma personKey no dia) |
|---|---|---|---|---|---|---|
| `EMAIL_CONFIRM` (+REQUIRED) | `PENDENTE_CONFIRMACAO` (segura a vaga por `CAPTACAO_CONFIRM_TTL_MINUTES`) | `CONFIRMATION_REQUEST` (só o link) | exigidos: `503 MAILER_DISABLED` / `503 SERVICE_UNAVAILABLE` / `429 EMAIL_RECIPIENT_LIMIT` / `429 EMAIL_IP_LIMIT` | não | **nunca** | resposta uniforme `201` (sem criar registro) |
| `NOTIFY_ONLY` com e-mail (REQUIRED, ou OPTIONAL informado) | `AGENDADO` (vaga definitiva; `confirmed_at = agora`, `confirm_expires_at` nulo) | `CONFIRMATION` (instruções + link de consulta), melhor esforço | **nunca** `503`/`429` por e-mail: SMTP desligado, links ausentes ou teto estourado viram outbox `SKIPPED` | sim | sim, uma vez | `409 ALREADY_BOOKED` |
| Sem e-mail (OPTIONAL não informado, ou OFF) | `AGENDADO` | nenhum (`donor_email` nulo) | irrelevante | sim | sim, uma vez | `409 ALREADY_BOOKED` |

Corrida de duplicidade (índice parcial, `P2002`) segue a mesma tabela. Os tetos `CAPTACAO_MAX_PER_IP_DAY` e os rate
limits em memória valem em todos os modos.

### Contrato da resposta `201` do POST

```
{
  appointment: { status, slotStart, slotDate, confirmExpiresAt, confirmable, cancelable, agenda: {...} },
  emailStatus: "PENDING" | "SKIPPED" | "NONE",   // NONE = não há e-mail; SKIPPED = não saiu (SMTP/teto) em modo sem confirmação
  nextStep:   "CHECK_EMAIL" | "BOOKED",           // CHECK_EMAIL = há e-mail a verificar; BOOKED = agendado, nada a verificar
  manageToken?: string                            // SEMPRE nos modos sem confirmação (com ou sem e-mail); UMA vez, nunca em EMAIL_CONFIRM
}
```

- `EMAIL_CONFIRM`: `status = PENDENTE_CONFIRMACAO`, `confirmExpiresAt` preenchido, `emailStatus = PENDING`,
  `nextStep = CHECK_EMAIL`, sem `manageToken`. É a mesma resposta para pedido novo, duplicado e honeypot.
- `NOTIFY_ONLY` com e-mail: `status = AGENDADO`, `confirmExpiresAt = null`, `nextStep = CHECK_EMAIL`, `emailStatus =
  PENDING` (ou `SKIPPED`), `manageToken`.
- Sem e-mail: `status = AGENDADO`, `emailStatus = NONE`, `nextStep = BOOKED`, `manageToken`.
- Honeypot: formato idêntico ao do modo da agenda (com `manageToken` aleatório descartável nos modos sem confirmação),
  nada gravado nem verificado no CAPTCHA. O `emailStatus` do honeypot espelha o do modo real: `PENDING` com e-mail
  (`SKIPPED` em modo sem confirmação com SMTP desligado), `NONE` sem e-mail.
  O campo-isca é `contact_ref` (nome não óbvio, para não sofrer autofill do navegador). O legado `website` continua
  aceito como honeypot por compatibilidade por uma versão (clientes antigos em cache); remova-o depois.
- Teto por rede (`CAPTACAO_EMAIL_MAX_PER_IP_HOUR`) também vale para o e-mail `CANCELLATION` disparado pelo
  `POST .../cancelar` (rede do portador do token); estourado, o e-mail vira outbox `SKIPPED` e o cancelamento segue.
  Cancelamentos do admin não têm teto por rede.
- Corpo da requisição: os campos de sempre, **mais `captchaToken`** (string, até 2048) nos modos sem confirmação.
  Em `EMAIL_CONFIRM` o campo é ignorado. `donor.email`: obrigatório (REQUIRED), opcional/vazio (OPTIONAL) ou
  proibido (OFF, `400` por `.strict`).
- Erros novos: `409 ALREADY_BOOKED` (sem dados do agendamento existente), `400 CAPTCHA_FAILED` (token ausente ou
  malformado), `403 CAPTCHA_FAILED` (rejeitado pelo provedor), `503 CAPTCHA_UNAVAILABLE` (provedor fora do ar/timeout,
  ou segredo ausente em produção), `409 AGENDA_CHANGED` (a política da agenda mudou entre a validação e o lock).

### `manageToken`: consulta e cancelamento sem e-mail

Sem e-mail, o doador **só tem o token mostrado na tela** para consultar (`GET /agendamentos/:token`) e cancelar
(`POST .../cancelar`) ou apagar os dados (`POST .../excluir`). O token é devolvido uma única vez (no banco fica só o
sha256). A página do site **deve** usar o token no **fragmento** (`/agendamento#<token>`) e lê-lo no cliente, para
ele não ir a logs de servidor, Referer nem analytics; nunca em query string. O site deve avisar o doador para anotar o
código/guardar o link.

### CAPTCHA (Cloudflare Turnstile)

Nos modos sem confirmação (`requiresCaptcha`), o POST exige `captchaToken`, verificado no servidor em
`https://challenges.cloudflare.com/turnstile/v0/siteverify` com `CAPTACAO_CAPTCHA_SECRET` e o IP do cliente já
resolvido (`clientIp`, nunca o do proxy). Serviço: `src/modules/captacao/infra/captacaoCaptcha.ts` (fetch injetável, timeout de 3 s,
token e segredo nunca vão para o log). A verificação roda depois da validação do corpo e do limite por pessoa+rede.
Segredo ausente: `503 CAPTCHA_UNAVAILABLE` (**fail-closed em qualquer `NODE_ENV`**, inclusive indefinido). A única
exceção é o opt-in explícito `CAPTACAO_CAPTCHA_DISABLED=true` **com** `NODE_ENV=development` ou `test` (a verificação é
pulada, com aviso único no log); em produção, ou com `NODE_ENV` indefinido/desconhecido, o opt-in é ignorado. Provedor
com erro/timeout/resposta inválida: `503 CAPTCHA_UNAVAILABLE` (nunca libera). O boot em produção registra erro se o
segredo faltar e avisa que `CAPTACAO_CAPTCHA_DISABLED` foi ignorado. Testes que precisam do POST sem Turnstile devem
injetar `fetch`/segredo ou definir o opt-in explicitamente.

### Riscos e privacidade (decisão do controlador)

- **Sem e-mail, o token da tela é a única prova de posse**: token perdido = o doador não consegue consultar nem
  cancelar sozinho; o **atendimento cancela** pelo painel (a vaga é liberada) e o doador agenda de novo.
- Sem o double opt-in não há prova de que o CPF informado é de quem agendou. A barreira contra abuso passa a ser:
  CAPTCHA + teto por rede (`CAPTACAO_MAX_PER_IP_DAY`) + rate limits + 409 de duplicidade por CPF. Quem conhece o CPF
  de outra pessoa pode ocupar uma vaga em nome dela; a gestão cancela (ação auditada).
- O `requiredFields` da **campanha** é só prefill da agenda gerada (ver seção Campanhas): não coleta nada por si; o CPF/nascimento passam a ser coletados apenas conforme a agenda final.
- O **aviso de privacidade global deve refletir** os modos usados: agenda sem e-mail não coleta nem usa e-mail;
  o CPF passa a ser a identificação do titular; a consulta/cancelamento é feita pelo código exibido na tela.
- Reenvio de e-mail pela gestão (`POST /emails/:id/reenviar`) em agendamento sem e-mail do doador: `409 NO_DONOR_EMAIL`.
- Anonimização, retenção, lista do dia e check-in funcionam com `donor_email` nulo (a lista do dia nunca exibe e-mail).
- `personKey`: CPF, senão e-mail canônico, senão telefone (prefixo `phone:`); sem nenhum dos três é erro (a validação
  do corpo já impede: `400` em `fields["donor.cpf"]` "Informe CPF, e-mail ou telefone").

### Vitrine e admin

- Público (`GET /agendas/:slug`): `fields.email` = modo (`REQUIRED`|`OPTIONAL`|`OFF`), `confirmation` =
  `EMAIL_CONFIRM`|`NOTIFY_ONLY`, `requiresCaptcha` (boolean) e `confirmTtlMinutes` (número só em `EMAIL_CONFIRM`;
  `null` nos demais).
- Admin: o DTO da agenda inclui `donorEmailMode` e `confirmationMode`; `POST /agendas` e `PUT /agendas/:id` aceitam os
  dois campos (create com defaults; update parcial).

## Confirmação por e-mail (double opt-in, modo `EMAIL_CONFIRM`)

1. `POST /api/public/captacao/agendas/:slug/agendamentos` cria `PENDENTE_CONFIRMACAO`, que segura a vaga
   por `CAPTACAO_CONFIRM_TTL_MINUTES` (padrão 30, nunca além do início do horário). O e-mail enviado contém
   **só** o link de confirmação. O token não aparece na resposta do POST.
2. O site recebe o token pelo link e chama `POST /api/public/captacao/agendamentos/:token/confirmar`
   (idempotente), que passa a `AGENDADO` e enfileira o e-mail de confirmação com as instruções e o link
   de consulta/cancelamento.
3. Quando o prazo vence, o pendente vira `EXPIRADO` e a vaga é liberada. A varredura roda a cada 5 min
   e anonimiza o agendamento (apaga respostas, contato e e-mails).
4. Sem SMTP configurado, sem `CAPTACAO_PUBLIC_BASE_URL` válida, ou com um teto de e-mail atingido, o POST
   é recusado sem gravar nada (`503 MAILER_DISABLED` / `503 SERVICE_UNAVAILABLE` / `429 EMAIL_RECIPIENT_LIMIT`
   / `429 EMAIL_IP_LIMIT`), para que nenhuma vaga fique presa a um pedido que não pode ser confirmado.
   Isso vale **só** para `EMAIL_CONFIRM`. A defesa contra abuso aqui é o double opt-in + os limites abaixo.

## Duplicidade em EMAIL_CONFIRM: resposta pública uniforme

A mesma pessoa (personKey: CPF, se informado, senão o e-mail canônico) só tem um agendamento ativo por
agenda/dia. Em `EMAIL_CONFIRM`, quando alguém tenta de novo, o POST **não** responde `409`: devolve o mesmo
`201` "verifique seu e-mail" de um pedido novo (mesmo formato, horário e prazo calculados igual), sem criar
registro e sem gerar token. Assim, quem só conhece o CPF (ou o e-mail) de alguém não descobre se essa pessoa
já agendou naquele dia. (Nos modos sem confirmação a duplicidade é `409 ALREADY_BOOKED` explícito, sem dados do
agendamento existente: não há e-mail para fechar o oráculo, e o CAPTCHA + tetos limitam a sondagem.)

- A duplicidade só é decidida depois das mesmas checagens de um pedido novo (teto por rede, vaga do horário,
  orçamento de e-mail do endereço informado), para que o resultado não vire um oráculo.
- O titular recebe um aviso (`DUPLICATE_ATTEMPT`, sem token, sem nome e sem nada do novo pedido) no e-mail
  do agendamento **existente**, dentro dos tetos. Se o teto daquele endereço estourou, o aviso fica `SKIPPED`
  e a resposta continua a mesma.
- Corrida pega pelo índice parcial (P2002) também devolve a resposta uniforme, sem e-mail.
- Contrato em `EMAIL_CONFIRM`: o site trata todo `201` como "verifique seu e-mail".

## Limites contra abuso nas rotas públicas

- POSTs públicos (agendar, confirmar, cancelar, excluir por token) exigem `Content-Type: application/json`
  (senão `415 UNSUPPORTED_MEDIA_TYPE`) e, se houver header `Origin`, que ele esteja em
  `CAPTACAO_PUBLIC_ORIGINS` (senão `403 FORBIDDEN_ORIGIN`). Sem a env, a regra é a do CORS público: fora de
  produção qualquer origem, em produção nenhuma.
- Rede do cliente: IPv4 por endereço (/32) e IPv6 por /64 (um assinante IPv6 recebe um /64 inteiro). Vale para
  o rate limit em memória e para o `ipHash` gravado (teto por rede por agenda/dia, cancelamento em lote).
- Em produção o servidor não sobe sem `TRUST_PROXY_HOPS` >= 1 (Railway = 1; Railway + Cloudflare = 2), a menos
  que `CAPTACAO_ALLOW_NO_PROXY=true` declare que não há proxy na frente.
- Limite por pessoa (5/h por agenda): só conta tentativas que passaram da validação do corpo e é chaveado por
  personKey **+ rede**. Um terceiro que conhece o CPF/e-mail do titular não consegue travá-lo de outra rede.
- Disponibilidade pública: intervalo de até 31 dias (o preview do admin segue com 62), limite próprio de 30/min
  por rede e cache em memória de 15 s por agenda+intervalo, invalidado em toda mudança de agenda (dados, regras,
  bloqueios, questionário) e de agendamento (criação, confirmação, cancelamento, presença, expiração,
  exclusão). O cache é por processo; a criação sempre reconfere as vagas com a agenda travada.
- Vitrine (`GET /agendas`) usa a mesma regra de oferta da página da agenda e da criação: some a agenda ACTIVE
  sem o consentimento global exigido (aviso; saúde se há questionário; responsável se aceita menores).

## Página pública de agendamento no SGA (`/#/agendar`)

Endpoints de vitrine (sem auth, mesmo `readLimiter` de 120/min por rede, `no-store`):

- `GET /api/public/captacao/agendas?serviceId=&unitId=&limit=&cursor=` -> `{ agendas, nextCursor }`
  - Query validada com zod `.strict()`: `serviceId`/`unitId` inteiros positivos; `limit` 1..50 (padrão 20); `cursor`
    opaco, até 2048 caracteres (devolvido em `nextCursor`; não interprete). Qualquer parâmetro desconhecido, valor inválido ou cursor
    inválido => `400 VALIDATION_ERROR` com `fields`.
  - `agendas[]`: `{ slug, name, description, unit: {id,name}|null, service: {id,name}|null }` (whitelist; nada de
    capacidade, regras, políticas ou id de agenda). Ordenação estável por `name`, depois `id`. `nextCursor` é `null`
    na última página. Unidade/serviço são buscados em lote por id (a agenda guarda os ids sem FK); inexistente => `null`.
  - Antes era um array puro; agora é o objeto acima (breaking change para consumidores antigos).
- `GET /api/public/captacao/filtros` -> `{ services: [{id,name}], units: [{id,name}] }`, só serviços/unidades com ao
  menos uma agenda ACTIVE e oferecida, ordenados por nome e id.
- Toda resposta de `/api/public/captacao/*` leva `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` e
  `Referrer-Policy: no-referrer`.

Configuração para a página dentro do SGA:

- `CAPTACAO_PUBLIC_ORIGINS` deve incluir a **origem do próprio SGA** (ex.: `https://sga.example`): o POST do front
  same-origin envia `Origin` e, fora da lista, responde `403 FORBIDDEN_ORIGIN`. Mantenha também a origem do portal
  externo se ele embutir/consumir a API.
- `CAPTACAO_PUBLIC_BASE_URL` / `CAPTACAO_PUBLIC_CONFIRM_URL` com o marcador `{token}` no formato
  `https://<sga>/#/agendar/agendamento/{token}`: o token fica no **fragmento**, que o navegador não envia ao servidor
  nem em `Referer`. Sem o marcador, uma URL com fragmento recebe o token como último segmento do fragmento
  (`https://<sga>/#/agendar/agendamento` -> `.../agendamento/<token>`); sem fragmento o token vai em `?token=`.
- `TRUST_PROXY_HOPS=2` atrás de Cloudflare + nginx (1 se só o nginx/Railway); valor errado deixa forjar o IP ou
  agrupa todos no IP do proxy.
- O nginx do front precisa repassar `X-Forwarded-For` (`$proxy_add_x_forwarded_for`).
- Política do `409 ALREADY_BOOKED` nos modos sem confirmação: inalterada (decisão pendente).

## Orçamento de e-mail

- Por destinatário: `CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY` (padrão 5) em 24 h, contado pelo e-mail
  **canônico**: minúsculas, sem o sufixo `+tag` (todos os provedores) e, no Gmail/Googlemail, sem pontos na
  parte local e com o domínio unificado. O endereço de envio continua o digitado. A mesma forma canônica
  entra na personKey por e-mail (quem já agendou com `maria+1@...` não agenda de novo com `maria+2@...`).
- Por rede de origem: `CAPTACAO_EMAIL_MAX_PER_IP_HOUR` (padrão 20) por hora, para os e-mails que o POST
  público dispara (pedido de confirmação e aviso de duplicidade), os únicos que alguém sem o token provoca.
- A contagem fica em `captacao_email_quota` (só HMACs: `recipient_hash` com o pepper e `ip_hash`), sem vínculo
  com o agendamento. Anonimizar/excluir o agendamento ou limpar o outbox **não** zera o teto. A tabela é
  apagada após 48 h (varredura de 5 min). Trocar `CAPTACAO_PEPPER` zera os tetos.
- Disjuntor global (`CAPTACAO_EMAIL_MAX_PER_HOUR`, janela deslizante de 1 h): não bloqueia doadores reais
  indefinidamente porque (1) a varredura do worker envia primeiro `CONFIRMATION_REQUEST` e `CONFIRMATION`, e
  depois cancelamentos e avisos de duplicidade, sempre por ordem de criação (quem entrou antes na fila sai
  antes); (2) perto do teto (sobra <= 20) a tentativa imediata pós-commit não envia, para o que acabou de
  chegar não passar à frente da fila; (3) pedidos de confirmação vencidos saem da fila na varredura de
  pendentes e não gastam cota; (4) o teto por rede limita quanto uma origem consegue enfileirar. Sob uma
  enxurrada distribuída maior que o teto, a fila anda em ordem e um pedido pode vencer antes de sair: o
  doador vê o prazo expirado e agenda de novo. Isso é aceito; o alerta de log ("teto global") é o sinal
  para o operador subir o teto ou investigar.

## Barramento: corpo das rotas admin da Captação

O `authMiddleware` não envia o corpo de `/api/admin/captacao/*` ao barramento (nem no header
`x-original-body` da validação nem no `originalBody` da auditoria): vai o marcador
`[Corpo omitido: dados pessoais]`. Método, URL e usuário continuam auditados. Motivo: a busca por titular
(`POST /agendamentos/busca`) e outras rotas levam CPF/e-mail e textos de consentimento.

## Limitação conhecida: CPF opcional (só com e-mail REQUIRED)

Com `requiredFields.cpf = OPTIONAL`, a regra "uma vez por pessoa/dia" depende do que o doador informa: a
personKey é o CPF quando ele vem e o e-mail canônico quando não vem. A mesma pessoa pode, portanto, agendar
duas vezes no mesmo dia (uma com CPF, outra sem; ou sem CPF com dois e-mails diferentes). O teto por rede
(`CAPTACAO_MAX_PER_IP_DAY`) e o double opt-in (cada pedido precisa de uma caixa de e-mail real) limitam o
abuso, mas não o impedem. Para a regra valer de verdade, a agenda deve pedir o CPF como `REQUIRED`. Agendas com
e-mail `OPTIONAL`/`OFF` **não** têm essa limitação: o CPF é obrigatório por validação (ver "Política de e-mail").

## Idade, menores e consentimentos

- `minAge`/`maxAge` por agenda (0..120, min <= max). A idade é contada em anos completos no dia local do
  horário (fuso da agenda). Fora da faixa: `422 INELIGIBLE` genérico, e nada é gravado.
- Sem `acceptsMinors` (e com `minAge` nulo ou >= 18), o mínimo efetivo é 18 sempre que existe alguma
  política de idade. Agenda sem nenhum limite e sem `acceptsMinors` não faz checagem de idade.
- Havendo política de idade, a data de nascimento é sempre `REQUIRED`.
- Agenda que aceita menores (`acceptsMinors` ou `minAge < 18`) exige a **autorização do responsável global**
  quando ACTIVE. Doador menor de 18 precisa enviar `guardianConsent: true`. O agendamento grava
  `guardian_consent_at` e o sha256 do texto.
- Agenda com questionário publicado exige o **consentimento de saúde global** quando ACTIVE. O doador envia
  `healthConsent: true`, e o agendamento grava `health_consent_at` e o sha256 do texto.

## Consentimento global (Admin > Configurações)

O aviso de privacidade, o consentimento de dados de saúde e a autorização do responsável são configuração
**global** (não há override por agenda; texto fixo, sem placeholders). Tabelas: `captacao_global_consent_versions`
(versões imutáveis: UPDATE e DELETE barrados por trigger; `UNIQUE(kind, version)`; uma linha por tipo não vazio) e
`captacao_global_consent_head` (linha única com a versão vigente; alvo de lock). A versão é `G-<n>`, gerada pelo
servidor, **uma só para os três tipos**. O global nasce **vazio** (sem seed na migration; ver "Ordem de deploy") e **global sem aviso (mín. 200
caracteres) tira todas as agendas do ar** (404 em vitrine, página, disponibilidade e POST: fail-closed).

- `GET /api/admin/captacao/consent-config` (só administrador) devolve `consentVersion`, `privacyNotice`,
  `healthConsentText`, `guardianConsentText`, `updatedAt`, `updatedBy {id, name}`, `impact {activeAgendas,
  activeWithQuestionnaire, activeAcceptingMinors}` e `limits {privacyNoticeMin, textMax}`.
- `PUT` (mesma rota) recebe `{privacyNotice, healthConsentText, guardianConsentText, ifVersion, approvalRef?}` (textos
  `string|null`, máx. 20 000; `healthConsentText` e `guardianConsentText`, quando preenchidos (não vazios após trim),
  exigem **mínimo de 20 caracteres** (`400 VALIDATION_ERROR` com `fields`); `approvalRef` opcional (string, máx. 200,
  ex.: ticket/data da aprovação jurídica) vai para `details.approvalRef` da auditoria, só quando há mudança; sem trim/normalização: o sha256 é do texto exato; vazio/branco vira null; o cliente **não** envia
  versão). `ifVersion` é a versão que o cliente viu (`null` se vazio): divergente => `409 CONSENT_CONFIG_CONFLICT`.
  Nenhum texto mudou => no-op `200` (sem versão nova, sem auditoria). Esvaziar/encurtar o que uma agenda ACTIVE
  exige (aviso < 200 caracteres; saúde com questionário publicado; responsável se aceita menores) =>
  `422 CONSENT_REQUIRED_BY_ACTIVE_AGENDAS` com `fields` por texto. Mudou => grava a versão `G-(n+1)`, move o
  ponteiro e audita `UPDATE_GLOBAL_CONSENT` (`user_id`, `details`: tipos alterados, versão anterior/nova e sha256
  anterior/novo; **nunca o texto**).
- Operador não identificável (sem id numérico > 0 no barramento): `403 OPERATOR_NOT_IDENTIFIED` no PUT (fail-closed:
  sem como auditar quem mudou, não muda).
- Autorização: **só administrador** (`/admin` ou `/administrador` no barramento). A rota é montada antes do guard
  por nível da Captação; gestão (`/captacao`) e atendimento recebem 403; barramento fora do ar, 503.
- Agenda: criar/atualizar com `privacyNotice`, `healthConsentText`, `guardianConsentText` ou `consentVersion` no
  corpo => `400` explícito (não é ignorado). O DTO da agenda não expõe mais esses campos. Colunas legadas
  (`privacy_notice`, `consent_version`, `health_consent_text`, `guardian_consent_text`) foram **removidas** na migration
  `20261204000001_limpeza_legado`; antes do drop, os textos que existiam nelas foram copiados para
  `captacao_consent_versions` (prova legada, imutável: UPDATE/DELETE/TRUNCATE bloqueados e FK RESTRICT). Por isso uma agenda
  com prova legada não pode ser excluída, só inativada (409).
- Público: mesmos campos do JSON (`consentVersion`, `privacyNotice`, `requiresHealthConsent`, `healthConsentText`
  só com questionário, `guardianConsentText` só se aceita menores), agora lidos do global. Os GETs usam cache de
  30 s por processo; o POST **nunca** usa cache.
- Agendamento: grava `consent_source = 'GLOBAL'`, `consent_global_version_id` (linha PRIVACY da versão),
  `consent_version = G-<n>` e os sha256 lidos da coluna `notice_sha256` da versão (não recalculados). Versão
  diferente da vigente => `409 CONSENT_OUTDATED` (com `currentVersion` no corpo). A confirmação por token **nunca**
  reavalia a versão: o pendente guarda o que o titular aceitou.

### Ordem de lock (sempre head -> agenda)

| Operação | Locks |
|---|---|
| PUT do global | `head FOR UPDATE` (não trava agendas) |
| POST de agendamento | `head FOR SHARE`, depois `agenda FOR UPDATE` |
| Criar/atualizar agenda, publicar questionário | `head FOR SHARE`, depois `agenda FOR UPDATE` |

Assim o PUT espera os POSTs em andamento (e vice-versa): nenhum agendamento grava uma versão que acabou de mudar e
nenhuma agenda é ativada contra um global que está sendo esvaziado. Não há ciclo, logo não há deadlock.

### Intervalo do bloco

O intervalo de bloco vive **só nas regras** (`slotIntervalMinutes` obrigatório, 5..720, em cada janela). A agenda
não tem mais intervalo (a coluna legada `captacao_agendas.slot_interval_minutes` fica com `DEFAULT 15`, sem uso).
O JSON público mantém `slotIntervalMinutes`, derivado: o menor intervalo entre as regras (`null` se a agenda não
tem regras). Agenda sem regras não gera horários.

### Ordem de deploy

1. Migrations SQL `20261030000001` (intervalo), `20261030000002` (consentimento global) e `20261030000003`
   (auditoria), antes do código novo. (A `...0001` tem backfill e um trigger de ponte para o código antigo.)
2. **Deploy do código novo.** Enquanto o global estiver vazio, todas as agendas ficam fora do ar (404 público,
   fail-closed): é a janela offline, e ela vai do start do container até o passo 3.
3. **Seed do global imediatamente** (o texto escolhido pelo jurídico), por uma destas vias:
   - script (recomendado, rastreável pelo sha256 aprovado), **no container novo, antes de abrir tráfego**:
     `npm run captacao:consent-seed -- --privacy-file X --health-file Y --guardian-file Z --approved-sha256 <sha256 do aviso de privacidade> [--ref "ticket/data jurídico"]`
     (na imagem de produção não há `tsx`: use `npm run captacao:consent-seed:prod -- <mesmos argumentos>`, que roda
     `dist/captacao-consent-seed.js`, gerado pelo `npm run build`). O script **exige o código novo**: chama o mesmo
     `updateConsentConfig` do Admin e usa as tabelas criadas pelo `db push` do container novo; não funciona contra o
     código antigo. Os arquivos precisam estar acessíveis dentro do container (volume/`cp`). `--health-file` e
     `--guardian-file` são opcionais (a validação contra as agendas ACTIVE continua valendo: 422 se faltar texto que
     elas exigem);
   - ou Admin > Configurações, logado como administrador.
4. Migrations SQL `20261030000004` (remove os 3 CHECKs de consentimento por agenda) e `20261030000005`
   (endurecimento: triggers de imutabilidade/monotonicidade e CHECK de origem do consentimento). Só depois do
   código: até a `...0004`, ativar uma agenda **nova** falha no banco (a agenda não tem `privacy_notice`); nesse caso
   a API responde `503 CONSENT_MIGRATION_PENDING` (não 500). A `...0005` não depende da `...0004` e pode ser aplicada
   antes ou depois do seed (a regra do INSERT aceita G-1 com o global vazio). Reversão SQL comentada nos arquivos.

O script de seed: só grava com o global **vazio** (`ifVersion: null`; global preenchido => `409
CONSENT_CONFIG_CONFLICT`); **recusa** se o sha256 do arquivo de privacidade (texto exato, byte a byte, inclusive
quebra de linha final: confira com `sha256sum arquivo`) diverge do `--approved-sha256` aprovado pelo jurídico; grava
`--ref` em `details.approvalRef` da auditoria `UPDATE_GLOBAL_CONSENT` (`user_id` nulo: execução fora do Admin).
Nunca imprime nem audita o texto, só versão e sha256.

> **Desde a refatoração do banco (fase 1, ver `docs/banco-refatoracao.md`)** o deploy NÃO usa mais `prisma db push`:
> o container roda `scripts/db-migrate.mjs` (`prisma migrate deploy`). As migrations citadas nesta página estão em
> `prisma/migrations_archive/` (histórico) e foram consolidadas em `prisma/migrations/0_baseline` +
> `20261201000001_restaura_integridade` (CHECKs, triggers, índices parciais, idempotente). **Não** aplique mais nada
> com `psql -f`; mudança nova de banco = nova pasta em `prisma/migrations/`.

#### Ordem de deploy da política de e-mail (migration `20261105000001_captacao_politica_email`)

1. **Aplicar a migration ANTES do código novo** (`psql -f prisma/migrations/20261105000001_captacao_politica_email/migration.sql`).
   É aditiva e idempotente: as colunas `donor_email_mode`/`confirmation_mode` entram `NOT NULL DEFAULT` (agendas
   existentes = comportamento atual), 3 CHECKs (domínio de cada coluna + combinação) e a CHECK de ações da auditoria
   ganha `UPDATE_DELIVERY_POLICY`. O código novo lê e grava as colunas: sem a migration, `prisma db push` as cria mas
   **sem** os CHECKs; o código antigo continua funcionando com a migration aplicada (ignora as colunas).
2. Configurar `CAPTACAO_CAPTCHA_SECRET` (segredo do Turnstile) **antes** de mudar qualquer agenda para um modo sem
   confirmação; sem o segredo essas agendas respondem `503 CAPTCHA_UNAVAILABLE` (fail-closed; só `CAPTACAO_CAPTCHA_DISABLED=true` em
   `NODE_ENV=development|test` pula, nunca em produção).
3. Deploy do código. Depois, mudar a política por agenda pelo admin (`PUT /agendas/:id`); o site deve estar pronto
   para `nextStep`, `manageToken` (fragmento `#`) e o widget Turnstile (`requiresCaptcha`) antes da virada.
4. Atualizar o aviso de privacidade global se alguma agenda deixar de coletar e-mail (ver "Riscos").

#### Verificação no boot

Com `NODE_ENV=production` o processo confere, via consulta ao catálogo, se as tabelas `captacao_global_consent_head` e
`captacao_global_consent_versions` e os triggers das migrations `...0002` e `...0005` existem. Se faltar algo, loga
`[captacao] CRITICAL: ...` (um por problema, com as migrations pendentes) e **segue de pé** (o resto do SGA não pode
cair por causa de um módulo opcional). Alerte nesse log. Também aponta índices parciais ausentes (a migration de
integridade não os cria se houver duplicatas) e CHECKs `NOT VALID` (linhas antigas que violam). Correção: `npm run
db:diagnostico`, limpar os dados e criar/validar o objeto (ver `docs/banco-refatoracao.md`).

#### Garantias no banco (migration `...0005`)

- `captacao_global_consent_versions`: UPDATE, DELETE e TRUNCATE barrados; INSERT só da versão `G-(n+1)` (n = ponteiro
  vigente; `G-1` se vazio), sem repetir `kind`+`version` e sem abrir versão já publicada. O PUT insere as linhas da
  nova versão **antes** de mover o ponteiro (por isso a regra compara com o ponteiro ainda em `G-n`).
- `captacao_global_consent_head`: o ponteiro só avança (versão nova existente em `versions` e numericamente maior;
  nunca volta a vazio); DELETE e TRUNCATE barrados.
- `captacao_agendamentos`: `consent_source = 'AGENDA'` exige `consent_global_version_id` nulo; `'GLOBAL'` exige a
  versão global **e** `consent_notice_sha256` (constraint `NOT VALID`: vale para escritas novas).

### Relatório para o jurídico (somente leitura)

`npm run captacao:consent-report` (`-- --full` imprime o texto inteiro) lista os textos distintos por sha256 de
`privacyNotice`/`healthConsentText`/`guardianConsentText` entre as agendas, com a contagem de agendas (total e
ACTIVE) e de agendamentos. Só SELECT.

## Cadastro de doador reutilizável (opt-in)

**Finalidade:** o doador que marcar a caixa "Guardar meus dados para agilizar próximos agendamentos" tem nome, e-mail,
CPF, telefone e nascimento guardados para pré-preencher agendamentos futuros. **Base legal:** consentimento específico,
separado e opcional (caixa desmarcada; o sha256 do aviso aceito fica em `profile_consent_sha256`).
Nunca entram no cadastro: respostas do questionário/saúde, dados de responsável, menores de 18, agendamentos sem CPF, sem e-mail
ou sem data de nascimento.

**Só com e-mail verificado.** O cadastro é gravado SOMENTE em agenda `EMAIL_CONFIRM` e SOMENTE na confirmação por link. Agendas
`NOTIFY_ONLY`/`OFF` nunca gravam (e-mail não verificado permitiria envenenar o cadastro de terceiro). Por isso
`donorProfileEnabled` na agenda pública = `CAPTACAO_DONOR_KEY` válida **e** `confirmationMode = EMAIL_CONFIRM` **e** a agenda pede CPF
**e** `donorEmailMode != OFF`. `saveProfile=true` fora disso, ou sem CPF/e-mail/data de nascimento no corpo, responde `400` com erro
no campo `saveProfile`. Menor de 18 agenda normalmente, mas a intenção não é guardada.

**Chave e cifra:** o cadastro é identificado pelo PAR CPF + e-mail (`lookup_key` = HMAC com `CAPTACAO_PEPPER` de
`donor:<cpf>:<e-mail canônico>`, UNIQUE). CPF, telefone e nascimento ficam cifrados (AES-256-GCM, chave derivada de
`CAPTACAO_DONOR_KEY`, >= 32 caracteres; sem ela o recurso fica desligado). A busca é só por `lookup_key`.
**Rotação/backup (riscos conhecidos):** perder ou trocar `CAPTACAO_DONOR_KEY` torna os cadastros ilegíveis; o formato cifrado é
`v1` e **não carrega identificador de chave (kid)**, então não há rotação gradual, só regravação. **Trocar `CAPTACAO_PEPPER`
invalida todos os `lookup_key`** (e os `personKey`/tetos): os cadastros existentes deixam de ser encontrados. Guarde as duas
chaves em cofre, com backup junto ao do banco.

**Recuperação (pré-preenchimento):** `POST /api/public/captacao/doadores/codigo` `{cpf,email,purpose,captchaToken}` responde sempre
`202 {ok:true}` (exista ou não cadastro; CAPTCHA obrigatório; limites por rede, por `lookup_key` e por destinatário). O código de
6 dígitos vai ao e-mail CADASTRADO (validade 10 min, uso único, máx. 5 tentativas por código, só o HMAC é guardado).
**Teto persistente por cadastro:** a soma das tentativas dos códigos das últimas 24 h acima de 15 bloqueia emitir (202 sem enviar) e
validar (`INVALID_CODE`). **Orçamento de e-mail separado:** os códigos usam um balde próprio em `captacao_email_quota` (HMACs em outro
espaço; `CAPTACAO_DONOR_CODE_MAX_PER_RECIPIENT_DAY`, padrão 5), então não gastam o teto dos e-mails de agendamento do destinatário.
`POST /doadores/verificar` `{cpf,email,code}` devolve `{donor:{name,phone,birthDate}}`; `POST /doadores/excluir` (código ERASE)
devolve `{erased:true}`. Qualquer falha: `400 {code:"INVALID_CODE"}`.

**Exclusão:** `POST /agendamentos/:token/excluir` e a anonimização admin só apagam o cadastro do par se o agendamento guardou a
intenção (`save_profile`, que só existe em EMAIL_CONFIRM) **e** foi confirmado por link; caso contrário anonimizam o agendamento
sem tocar no cadastro (ninguém apaga o cadastro alheio agendando com o par da vítima). Toda exclusão (titular por código, por token
ou admin) também zera `save_profile`/`profile_consent_sha256` dos agendamentos PENDENTES do par, para a confirmação posterior não
recriar o cadastro.

**Retenção:** sem prazo (decisão do controlador); apagado a pedido do titular ou do admin. `last_used_at` fica registrado para uma
**política futura de inatividade** (a definir). Códigos vencidos são apagados na varredura de `captacaoRetention`, e o e-mail do
código perde corpo **e destinatário** após a validade.
**Direitos:** admin (Gestão): `POST /api/admin/captacao/agendamentos/busca` (devolve também `donorProfiles`, só metadados),
`POST /doadores/busca` e `POST /doadores/excluir`. Auditoria sem PII: `DONOR_PROFILE_SAVE | PREFILL | ERASE`.

**Risco residual aceito (M4):** o tempo de resposta do pedido de código pode diferir levemente com/sem cadastro (a resposta e o
trabalho de orçamento são os mesmos, mas a escrita do código e do e-mail só ocorre quando há cadastro). Mitigação: CAPTCHA, limites
por rede/par/destinatário e o teto diário; não há equalização artificial de tempo.

**Pré-requisito para produção (A1):** o consentimento do cadastro usa hoje o aviso de privacidade global; o texto próprio, específico
e separado da caixa depende de aprovação do jurídico e deve estar publicado ANTES de definir `CAPTACAO_DONOR_KEY` em produção.

**Ordem de deploy:** aplicar a migration `20261108000001_captacao_doador` ANTES do código; só depois (e após o item acima) definir
`CAPTACAO_DONOR_KEY` (sem a chave o recurso permanece desligado).

## Campanhas (só Gestão)

Uma **campanha** é uma ação de captação (mutirão, coleta externa, estoque crítico...). Ela é **interna**: gera **várias agendas** (1:N,
`captacao_agendas.campanha_id`, não único, FK `ON DELETE RESTRICT`) e **limita de verdade** as agendas vinculadas. Parâmetros da agenda
(capacidade, regras, política de e-mail...) **não** ficam na campanha: há uma só fonte de verdade, a própria agenda. A campanha não grava nada no
agendamento; os indicadores são derivados por `agendaId`. Contrato: `src/modules/captacao/domain/captacaoCampanha.ts` (zod `.strict()`, domínio puro, tipos de resposta).

### Rotas (`/api/admin/captacao/campanhas`, só gestão; atendimento 403, sem token 401)

Montadas depois do guard por nível e **fora** da allowlist do atendimento (que não mudou). O service também recusa o atendimento (`403 MANAGEMENT_ONLY`).

| Rota | O que faz |
|---|---|
| `GET /campanhas?status&actionType&unitId&serviceId&q&page&limit` | Lista paginada (`{items,total,page,limit}`), cada item com o DTO + `indicators` |
| `POST /campanhas` | Cria (sempre `DRAFT`). 201 com o detalhe |
| `GET /campanhas/:id` | Detalhe: DTO + `indicators` + `agendas[]` (`{id,slug,name,status}`) + `agendaPrefill` (sugestão derivada, nunca gravada) |
| `PUT /campanhas/:id` | Atualização parcial (`null` limpa os opcionais; `status` não passa por aqui) |
| `PATCH /campanhas/:id/status` | `{status}`; transições abaixo |
| `DELETE /campanhas/:id` | `409 HAS_AGENDAS` (com `agendas`) se houver agenda vinculada |
| `POST /campanhas/:id/agenda` | Gera a agenda **DRAFT** vinculada; corpo = o de `POST /agendas` + `regras?` + `bloqueios?` |

### Regras

- **Status**: `DRAFT -> ACTIVE|CANCELLED`; `ACTIVE <-> PAUSED`; `ACTIVE|PAUSED -> ENDED|CANCELLED`; `ENDED` e `CANCELLED` terminais
  (`409 INVALID_TRANSITION` com `from`/`to`). `ENDED` também é **derivado**: `ACTIVE`/`PAUSED` com `endsOn` anterior a hoje (fuso da campanha) aparece como
  `effectiveStatus: "ENDED"` e é tratado como terminal. Ativar com o período já encerrado: `400` em `fields.status`.
- **Período limita as agendas**: a agenda vinculada só oferece vagas se a campanha está `ACTIVE` e a data local (fuso da **agenda**) está em
  `[startsOn, endsOn]`. Janela efetiva = interseção de regras da agenda, janela da campanha e `maxAdvanceDays`. Fora disso (inclusive **antes** do início):
  sem horários na disponibilidade pública e no preview do admin, **404 fail-closed** na página, na vitrine/filtros e no `POST` (mesma regra de oferta do
  consentimento global, `offerProblems`). Horário fora da janela no `POST`: `400 INVALID_SLOT`. Agendamentos já feitos **nunca** são apagados nem reescritos.
- **Janela de inscrição (`bookingOpensAt`/`bookingClosesAt`) VALE, em instante** (datetime com fuso, não só data): antes de `bookingOpensAt` ou depois de
  `bookingClosesAt` a oferta fecha, igual ao resto do gate da campanha (`campaignBlocksOffer(campanha, hoje, agora)`): 404 fail-closed na página e na
  vitrine, 404 na disponibilidade, `POST` recusado sob o lock (404). Os instantes são inclusivos (no instante exato de abrir e de fechar ainda oferece;
  um instante antes/depois fecha). Pontas opcionais. Invariante `closes > opens` (zod + CHECK `captacao_campanhas_booking_window_check`).
  **A oferta só existe dentro de `[startsOn, endsOn]` E da janela de inscrição.** Campanha `ACTIVE` antes de `startsOn` continua fechada: abrir inscrições
  antes do início não faz pré-inscrição (para isso, comece o período mais cedo). Os slots seguem sujeitos ao período `[startsOn, endsOn]`.
- **Mudar o período** de modo que agendamentos existentes (AGENDADO ou pendente no prazo) fiquem fora da nova janela: `409 APPOINTMENTS_OUTSIDE_PERIOD` com
  `appointmentsOutside` (contagem); nada é gravado. Depois de mudar período/status, o cache de disponibilidade (`captacaoAvailabilityCache`) das agendas
  vinculadas é invalidado.
- **Metas são só indicador** e nunca bloqueiam. `indicators`: `totalAgendas`, `scheduled` (AGENDADO), `attended` (COMPARECEU), `noShow` (FALTOU),
  `cancelled` (CANCELADO) e `progress` (`donors`: comparecidos x `goalDonors`; `appointments`: agendados+comparecidos+faltas x `goalAppointments`; `pct` sem teto).
  Só contagens agregadas, sem dado pessoal.
- **Geração de agenda**: usa `createAgendaInTx` (a mesma validação de `POST /agendas`, que continua igual). `unitId`/`serviceId` precisam ser os da campanha;
  `status` só `DRAFT` (ative pela agenda); `campanhaId` no corpo é ignorado (o vínculo vem da rota); campanha encerrada/cancelada: `409 CAMPAIGN_CLOSED`.
  O `timezone` da agenda gerada também precisa ser o da campanha (`400` com `fields.timezone`): a oferta pública usa o **fuso da agenda** para decidir
  "hoje" e as datas `[startsOn, endsOn]`, então um fuso diferente deslocaria o período. `agendaPrefill.description` vem só de `publicText` (a `description`
  da campanha é interna e nunca é sugerida, porque a descrição da agenda é pública).
- **Cache de disponibilidade e campanha**: o valor em cache guarda o gate da campanha e o fuso da agenda; a cada leitura a data de hoje é reavaliada contra
  `[startsOn, endsOn]` e o **instante** contra a janela de inscrição (`campaignBlocksOffer`). Campanha fora do período/janela não serve mais o cache: segue para o caminho autoritativo, que responde 404. Mudança de
  status/período/janela feita no admin invalida o cache no mesmo processo; em outras réplicas, pausar/cancelar vale no máximo após o TTL de 15 s.
- **Unidade, serviço e fuso travados com agendas**: com ao menos uma agenda vinculada, `PUT /campanhas/:id` que MUDE `unitId`/`serviceId`/`timezone`
  responde `409 CAMPAIGN_LOCKED_FIELDS` (`lockedFields` + `fields`); reenviar o valor atual não é mudança. Na agenda vinculada, `PUT /agendas/:id` que troque
  `unitId`/`serviceId`/`timezone` para valor diferente do da campanha responde o mesmo `409`. Sem agendas (ou agenda avulsa) seguem editáveis. O front
  bloqueia os mesmos campos (aba Dados da campanha e aba Dados da agenda).
- **Só cadastro (sem indicador nem efeito)**: metas de bolsas (`goalBags`), de primeira doação (`goalFirstTimePct`) e por tipo sanguíneo
  (`goalByBloodType`); `utm*` e `materialUrls`; `minWeightKg` e `priorityBloodTypes` (a agenda não tem campo equivalente: o pré-preenchimento do assistente de
  agenda não os leva). Só `goalDonors` e `goalAppointments` viram indicador.
- **Dados pedidos ao doador (`requiredFields`, migration `20261111000001_captacao_campanha_dados_doador`)**: coluna JSONB opcional da campanha
  (`captacao_campanhas.required_fields`, CHECK: nula ou objeto) com o mesmo formato da agenda (`{ phone?, cpf?, birthDate? }` -> `REQUIRED|OPTIONAL`;
  chave desconhecida e modo fora do enum => `400`). É só o **valor inicial (prefill)** dos "Dados pedidos ao doador" das agendas geradas: **não restringe**
  a agenda (que segue editável e é a única fonte de verdade) e **agendas já geradas não mudam**. `null`/ausente = a campanha não define (padrão da agenda).
  `PUT`: ausente não muda; `null` volta ao padrão (`Prisma.JsonNull`). Com política de idade na campanha (`minAge`/`maxAge`/`acceptsMinors`) a data de
  nascimento é sempre `REQUIRED` (`effectiveRequiredFields`, a mesma regra da agenda): aplicada na gravação (estado final, também quando só a idade muda e já
  há `requiredFields`) e em `agendaPrefill.requiredFields`. Leitura tolerante: valor gravado fora do schema vira `null`. Não invalida o cache de disponibilidade
  (não afeta a oferta). Auditoria: só o **nome** `requiredFields` em `details.fields`. Não aparece no JSON público (`PublicCampaign` é whitelist).
  **Privacidade**: a campanha pode pré-configurar a coleta de telefone, CPF e data de nascimento. O CPF só passa a ser obrigatório na agenda gerada quando ela
  dispensa o e-mail (`OPTIONAL`/`OFF`: o CPF vira a identificação do titular) e a data de nascimento só é forçada para conferir a idade. O aviso de privacidade
  global (Admin > Configurações, conteúdo do controlador) precisa citar o CPF como identificador e o uso do nascimento para conferência de idade; se não citar,
  publicar nova versão do aviso (`G-n`).
- **"A agenda sumiu": como diagnosticar** (a agenda de campanha some do site/vitrine, mas continua no admin). Confira, nesta ordem: (1) status da agenda
  (`ACTIVE`); (2) status da campanha (`ACTIVE`; `PAUSED`/`DRAFT`/`ENDED`/`CANCELLED` fecham; `ENDED` também é derivado de `endsOn` passado); (3) período: hoje
  (fuso da agenda) dentro de `[startsOn, endsOn]`, inclusive antes do início; (4) janela de inscrição: agora entre `bookingOpensAt` e `bookingClosesAt`;
  (5) consentimento global completo. Na aba Dados da campanha o aviso "No ar / Fora do ar / Inscrições encerradas" resume (1)-(4).
- **URLs e textos**: `partnerLogoUrl` e `materialUrls` exigem `https://` no valor enviado (maiúsculas do esquema são aceitas) e são gravadas normalizadas
  (`URL.href`); o banco tem CHECK por elemento de `material_urls` (função `captacao_urls_all_https`). `publicText` rejeita caracteres bidi/invisíveis.
  O filtro `q` da listagem trata `%`, `_` e `\` como texto literal.
- **Unicidade**: `slug` e `campaignCode` (maiúsculas, 3..20) únicos: `409 CAMPAIGN_CONFLICT` com `fields`.
- **Ordem de lock**: consentimento global (`FOR SHARE`) -> campanha (`FOR UPDATE`; `FOR SHARE` no `POST` de agendamento) -> agenda. Assim uma mudança de período
  espera os agendamentos em andamento e nenhum cai fora da janela nova.
- **Público**: o JSON da agenda ganha só `campaign: { name, publicText, startsOn, endsOn } | null` (whitelist; nada de meta, coordenação, orçamento ou notas).
- **Auditoria** (só ids, mesma transação, fail-closed): `CREATE_CAMPAIGN`, `UPDATE_CAMPAIGN` (`details.fields` = **nomes** dos campos enviados, nunca valores),
  `DELETE_CAMPAIGN`, `SET_CAMPAIGN_STATUS` (`from`/`to`), `GENERATE_CAMPAIGN_AGENDA` (`agendaId` + `details.campaignId`).

### Endereço do local (sem coordenadas)

O local da campanha é um endereço normal: `zip` (CEP, 8 dígitos), `addressLine` (logradouro), `addressNumber`, `addressComplement` (opcional, até 100),
`district`, `city`, `state` (UF). **Não há latitude/longitude**: nem coluna, nem campo no contrato. No front, o CEP é consultado no **ViaCEP**
(`https://viacep.com.br/ws/{cep}/json/`, base dos Correios; a API oficial dos Correios exige contrato/token, que não pode ir ao navegador) e preenche só os campos
vazios. O mapa de conferência usa o embed do OpenStreetMap e geocodifica **sob demanda** no Nominatim (botão "Ver no mapa" ou fim da busca de CEP);
as coordenadas ficam só na memória do navegador e **não são salvas**. O back não recebe nem guarda nada disso. CSP do SPA: `connect-src` para `viacep.com.br`
e `nominatim.openstreetmap.org`; `frame-src` para `www.openstreetmap.org` (ver `SGAFront/nginx/security-headers.conf.template`).

### Ordem de deploy (migration `20261109000001_captacao_campanhas`)

1. **Aplicar a migration ANTES do código novo** (`psql -f prisma/migrations/20261109000001_captacao_campanhas/migration.sql`). Aditiva e idempotente
   (`CREATE ... IF NOT EXISTS`, CHECKs recriadas, FK em bloco `DO`). `prisma db push` cria tabela e coluna, mas **não** os CHECKs (domínios, período, metas,
   idades, tamanhos) nem a CHECK de ações da auditoria. O código novo lê `campanha_id` em toda consulta de agenda: sem a migration (e sem `db push`) as
   agendas falham. O código antigo continua funcionando com a migration aplicada.
2. Deploy do código. Campanhas só afetam agendas **criadas pela campanha**; as agendas existentes seguem iguais.
3. **Reversão** (manual): apagar as linhas de auditoria das 5 ações novas, recolocar a CHECK de ações anterior (migration `20261108000001`),
   `ALTER TABLE captacao_agendas DROP COLUMN campanha_id` (as agendas deixam de ser limitadas), `DROP TABLE captacao_campanhas` e
   `DROP FUNCTION captacao_urls_all_https(text[])`.

### Convite da campanha fechada (`audienceKind = FECHADO_PARCEIRO`)

- **Admin (só gestão)**: `GET /campanhas/:id/convite` (`{enabled,url,shortUrl,shortCode,rotatedAt,partnerName,partnerEmailAvailable}`; aberta => `enabled:false`),
  `POST /campanhas/:id/convite/novo` (novo link; o anterior para de valer) e `POST /campanhas/:id/convite/enviar-email` (202 `{queued:true}`; 400 `fields.partnerEmail`
  sem e-mail do coordenador; 409 `CAMPAIGN_NOT_CLOSED`; 429/503 por teto de e-mail/SMTP/origem pública). Auditoria `ROTATE_CAMPAIGN_INVITE` / `SEND_CAMPAIGN_INVITE` só com ids.
- **Token nunca armazenado**: `HMAC-SHA256(CAPTACAO_PEPPER, "invite:<id>:<invite_rotated_at ms>")` em base64url (256 bits), recomputado a cada GET; o banco guarda só o
  sha256 (`invite_token_hash`) e o código curto (`invite_short_code`, 8 chars sem I/O/0/1). Trocar o pepper invalida os links (o próximo GET do admin regrava o hash).
  Mudar o público da campanha (aberto <-> fechado) zera o convite.
- **Origem dos links**: a de `CAPTACAO_PUBLIC_BASE_URL` (`<origem>/convite/<slug>?c=<token>`, `<origem>/c/<código>`); sem ela `url`/`shortUrl` vêm nulos.
- **Público**: `GET /api/public/captacao/convite/:slug?c=<token>` -> `{state:"OK",campaign,agendas}` | `{state:"REPLACED"}` | `{state:"CLOSED"}` (sempre 200; token errado, slug
  inexistente ou campanha aberta => REPLACED idêntico); `GET /convite-curto/:code` -> `{slug,token}` ou 404. Agenda de campanha fechada some da vitrine/filtros e só abre
  (`GET /agendas/:slug?c=`, `/disponibilidade?...&c=`, `POST /agendas/:slug/agendamentos` com `inviteToken` no corpo) com o token vigente; sem ele, 404 genérico.

### LGPD das metas e do convite (migration `20261209000001_captacao_lgpd_agregados`)

Achados das revisões de LGPD/segurança dos commits `5b44618`, `f9cc29d` e `9698902`.

- **Consentimento de saúde nas perguntas de campanha.** Pergunta de meta/situação coleta dado sensível (tipo sanguíneo, situação de saúde). O GET público da agenda
  devolve `requiresHealthConsent: true` e `healthConsentText` quando há questionário **ou** `campaignQuestions`; o POST exige `healthConsent: true` (400 `fields.healthConsent`)
  e grava `healthConsentAt` + `healthConsentSha256` (prova da versão vigente) mesmo sem questionário. Fail-closed: se o texto de saúde global for removido, a pergunta de
  campanha deixa de ser servida. No admin, `perguntar: true` em meta/situação só é salvo com texto de saúde vigente (400 por campo `customGoals.metas.<i>.perguntar` /
  `customGoals.situacoes.<j>.perguntar`; ordem de lock head -> campanha). Meta `obrigatoria: true` continua permitida (decisão de produto); o front deve oferecer
  "Prefiro não informar" nas não obrigatórias (a resposta é opcional por padrão).
- **Texto global de saúde.** As versões são imutáveis e o texto é aprovado pelo jurídico: o código não o altera. Para ligar perguntas de campanha, publicar versão nova
  (Admin > Configurações, `ifVersion` da vigente) citando "perguntas da campanha (ex.: situação e tipo sanguíneo), usadas apenas em contagem agregada, sem identificar você"
  (cláusula sugerida: `HEALTH_CONSENT_CAMPAIGN_CLAUSE`). O `captacao:consent-seed` devolve `healthCoversCampaignQuestions` e avisa quando o texto não cita as perguntas.
- **Anonimização real das respostas de meta.** `captacao_agendamento_metas` liga a resposta ao agendamento (não é anônima enquanto ele existe). Na retenção automática,
  agendamento COMPARECEU tem a resposta somada em `captacao_campanha_meta_contagem` (contador por campanha e opção/situação) e a linha é apagada num só comando
  (`DELETE ... RETURNING` + `UPSERT`, atômico e sem contagem em dobro). Cancelamento, exclusão pelo titular (`/excluir`), anonimização pelo admin a pedido e pendente
  EXPIRADO descartam **sem** agregar (`keepAggregate: false`). `created_at` da resposta é só o dia. O realizado = linhas vivas COMPARECEU + contadores; opção/meta/situação
  com resposta viva **ou** contador > 0 não pode ser removida (409 `CUSTOM_GOALS_IN_USE`), nem a campanha excluída (409 `HAS_GOAL_ANSWERS`).
- **k-anonimato do realizado (`K_ANONYMITY = 5`).** `goalsProgress`: com menos de 5 comparecidos na campanha, ou célula com contagem de 1 a 4, `realizado` e `pct` vêm `null`
  e `suppressed: true` (front mostra "<5"). Vale para opção, situação, `semMeta` (`suppressed`) e `semResposta` (`null`). Zero não é suprimido; o alvo (`meta`) nunca é.
  Limite conhecido: sem supressão complementar (a diferença com o total ainda permitiria deduzir uma célula quando todas as outras aparecem).
- **Convite no outbox.** `captacao_email_outbox.campanha_id` liga o `CAMPAIGN_INVITE` à campanha. Ao trocar o link (`ROTATE`) ou mudar o público, o que não saiu é limpo
  (PENDING vira FAILED `INVITE_REPLACED`/`AUDIENCE_CHANGED`; FAILED/SKIPPED perdem destinatário, assunto e corpo). Varredura de TTL de 48 h (`CAMPAIGN_INVITE_TTL_HOURS`,
  junto da varredura de pendentes) apaga o resto (FAILED/EXPIRED). O e-mail ganhou o aviso do canal de correção/eliminação (controlador/encarregado). Excluir o parceiro
  não apaga e-mail já enviado ao coordenador (cópia na caixa dele fora do nosso controle); o convite pendente cai pelo TTL.
- **Auditoria.** `CREATE_CAMPAIGN_INVITE` (convite criado no 1º GET, só ids). `UPDATE_CAMPAIGN_GOALS` ganhou `questionChanges`: sha256 (hex) de/para dos textos de pergunta
  alterados, nunca o texto.
- **Pepper e link curto.** A validação pública do token recalcula `HMAC(pepper atual, campanha, instante)` e compara em tempo constante (`inviteTokenValid`); o hash do banco não
  decide mais. Trocar o pepper invalida o token antigo (página, disponibilidade, POST) e o link curto (`/convite-curto/<code>` -> 404, pois o hash gravado é do pepper antigo)
  até o gestor reabrir o convite (regrava o hash). O código curto não expira por data própria: vale enquanto o convite vale (a página responde CLOSED fora do período/janela).
  O log HTTP redige `/convite-curto/<code>` e `?c=<token>`.

## Notificações internas por e-mail (estoque sanguíneo crítico)

O alerta de estoque crítico (`estoqueAlerta.ts`) ganhou um segundo destino, **e-mail para os funcionários da fundação**, ao lado do webhook (que segue idêntico). Só o alerta
de estoque (crítico/emergência; `estoque.normalizado` não gera e-mail). O WhatsApp tem seção própria abaixo.

- **Configuração por empresa, no banco** (`captacao_notificacao_config`, migration `20261221000001_captacao_notificacoes_internas`): habilitado (padrão **false**),
  espera aleatória entre e-mails (`delayMinMs`..`delayMaxMs`, 0..600000), lote por rodada (1..200), teto por hora (1..5000), janela de horário (`HH:MM`..`HH:MM`, fim exclusivo; início > fim
  atravessa a meia-noite; fuso padrão `America/Maceio`), assunto com `{{tipoSanguineo}} {{situacao}} {{quantidade}} {{minimo}} {{ideal}} {{detectadoEm}} {{nome}}`
  (variável desconhecida é recusada). A coluna `body` continua no contrato, mas o e-mail **não a usa** (o corpo é fixo, abaixo). **SMTP: só o do sistema** (`SMTP_*`); nada de SMTP/senha no banco. Sem `SMTP_HOST` o aviso por e-mail fica desligado.
- **Corpo fixo, layout do HEMOSE** (`estoqueEmailTemplate.ts`): só variam o nome (dois primeiros; sem cadastro, "colega"), o painel dos 8 tipos, a data e o link. O painel (`domain/estoquePainel.ts`) sai da
  **mesma leitura** que gerou o alerta e tem os níveis Emergência, Crítico, Alerta e Adequado; tipo sem leitura ou sem faixa cadastrada aparece "Sem dados". "Atualizado em" é o momento da leitura
  (o `updated` da view é a validade das bolsas). O botão usa `<origem de CAPTACAO_PUBLIC_BASE_URL>/#/agendar?empresa=<slug>`; sem a variável o e-mail sai sem botão, com aviso no log.
  As imagens ficam no **SGAFront** (`public/assets/email-hemose`) e o HTML aponta para `<origem de CAPTACAO_PUBLIC_BASE_URL>/assets/email-hemose/<arquivo>`; a origem precisa ser acessível pela internet
  (o Gmail baixa as imagens pelos servidores dele) e, sem a variável, o e-mail sai sem imagens. Não usamos `cid:`: na homologação as imagens embutidas chegaram como anexos soltos. Arte nova => nome de arquivo novo
  (os clientes guardam cópia por URL).
- **Destinatários** (`captacao_notificacao_destinatarios`, e-mail em minúsculas, único por empresa): usuários ativos da empresa (opcional só admins), digitados e CSV
  (`,` `;` ou tab, BOM, cabeçalho opcional, máx. 2000 linhas/200 KB; prévia sem gravar ou confirmar; duplicados case-insensitive e inválidos reportados com o número da linha).
  `optOut` = descadastrado: não recebe.
  **Nome (opcional, até 120 caracteres)**: coluna `nome` (migration `20261222000001`). O e-mail abre com `Olá, <nome>!`; sem nome, `Olá, colega!`. Entradas: digitado (`emails` aceita texto ou `{ email, nome }`), usuários do sistema (nome do cadastro), CSV (cabeçalho `nome`/`name`/`nome completo`/`contato`, em qualquer ordem; sem cabeçalho a 2ª coluna é o nome) e `PATCH /destinatarios/:id` (`{ nome?, optOut? }`; vazio limpa). Nome é dado pessoal: nunca vai para log, auditoria nem histórico (o histórico segue mascarado).
- **Fila própria** (`captacao_notificacao_outbox`): o notifier (`estoqueAlertaEmail.ts`) só **enfileira** (1 linha por destinatário e por evento) em cada empresa ativa que habilitou; o
  worker (`notificacaoInternaWorker.ts`) segue o desenho do `emailWorker`: claim `FOR UPDATE SKIP LOCKED` (uma linha por vez), backoff 1/5/15/60 min, FAILED na 5ª falha,
  `lastError` só com código, SENT apaga destinatário e corpo (o histórico guarda só o endereço mascarado, `j***@dominio.com`). Respeita janela, lote, teto/hora (contado no banco) e a espera
  aleatória (entre os envios, nunca com linha em SENDING). Desabilitado/fora da janela: a fila apenas espera. "Aceito" para o estado do alerta = enfileirado; desabilitado ou sem destinatários não falha o job;
  falha ao enfileirar em alguma empresa falha o job (a rodada repete; pode duplicar o aviso nas empresas que já tinham enfileirado).
- **Rotas** (só administrador, permissão `sistema.notificacoes.gerir`, no router admin da Captação, prefixo `/api/admin/captacao/notificacoes-internas`): `GET|PUT /config`;
  `GET|POST /destinatarios`, `POST /destinatarios/importar-usuarios`, `POST /destinatarios/importar-csv` (`{csv, modo: "previa"|"confirmar"}`), `PATCH|DELETE /destinatarios/:id`;
  `POST /teste` (envia na hora com o **estoque real** do momento; 503 `MAILER_DISABLED` sem SMTP, 503 `ESTOQUE_INDISPONIVEL` se o estoque não puder ser lido); `GET /historico` (paginado, filtro `status`); `POST /historico/:id/reenviar`. Teste e importações têm rate limit por rede.
- **Auditoria** (`captacao_audit_log`, só nomes de campos e contagens, nunca e-mails): `UPDATE_NOTIFICATION_CONFIG`, `ADD_NOTIFICATION_RECIPIENTS`, `REMOVE_NOTIFICATION_RECIPIENT`, `RESEND_NOTIFICATION`.
- **Limites conhecidos**: o job de estoque é global (uma verificação por rodada) e o estado de dedupe fica em memória; ao LIGAR o aviso (desligado -> ligado) os tipos que já estão no nível de alerta são enfileirados na hora (`notificacaoAoLigar.ts`; só com SMTP; falha aí não impede salvar), mas só se NÃO houver aviso de estoque na fila/enviado dentro da janela do lembrete (`ESTOQUE_ALERTA_REPETIR_HORAS`, padrão 6 h): ligar e desligar várias vezes não duplica. **Vários tipos no mesmo lote = UM e-mail por destinatário**: no assunto `{{tipoSanguineo}}` lista os tipos do lote (mais grave primeiro) e `{{situacao}}` as situações distintas (`renderAssunto`).
  (`ESTOQUE_ALERTA_REPETIR_HORAS`). Linhas SENT/FAILED do outbox interno ainda não têm varredura de retenção própria.

## Notificações internas por WhatsApp (estoque sanguíneo crítico)

Mesmo aviso do e-mail interno, agora também por **WhatsApp via Evolution API**, como mais um destino do alerta de estoque (ao lado do webhook e do e-mail, que seguem idênticos). Só crítico/emergência (`estoque.normalizado` não gera mensagem). Só quem tem `sistema.notificacoes.gerir`.

- **Credenciais**: ficam no ENV do servidor (`EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE_NAME`, lidos por `platform/whatsapp/whatsapp.ts`), como o SMTP do sistema. Nada disso vai para banco, resposta, log ou teste; `GET /status` devolve só `{ configured }`. Sem Evolution válida o canal fica desligado: o notifier não entra no job, o worker não agenda nada, teste e reenvio respondem 503 `WHATSAPP_DISABLED`.
- **Configuração por empresa** (`captacao_notif_wa_config`, migration `20261223000001_captacao_notificacao_whatsapp`, tabelas novas; as do e-mail não mudam): habilitado (padrão **false**), espera aleatória `delayMinMs`..`delayMaxMs` (padrão **8000..20000**, limite 0..600000), lote por rodada (padrão **10**, 1..100), teto por hora (padrão **30**, 1..2000), janela de horário (padrão 08:00..20:00, fim exclusivo; início > fim atravessa a meia-noite; fuso `America/Maceio`) e corpo (3..1000 caracteres, texto puro, sem assunto) com `{{tipoSanguineo}} {{situacao}} {{quantidade}} {{minimo}} {{ideal}} {{detectadoEm}}` (variável desconhecida => 400 com `fields`). Os padrões são mais conservadores que os do e-mail por causa do risco de bloqueio do número.
- **Destinatários** (`captacao_notif_wa_destinatarios`): telefone normalizado (só dígitos, `55` + DDD + celular de 9 dígitos, ex.: `5582999998888`), único por empresa; nome opcional (até 120), `source` MANUAL | CSV, `optOut`. Reaproveita `domain/telefone.ts`: só celular (status `ok`/`corrigido`) é aceito; fixo, curto, repetido, DDD inexistente ou vários números no mesmo campo são rejeitados, e o telefone precisa trazer DDD (não se assume DDD padrão). Máscara, aspas do Excel (`="8299..."`), DDI e zero de tronco são aceitos. CSV: cabeçalho `telefone|celular|whatsapp|fone|numero` e opcional `nome|name|nome completo|contato` em qualquer ordem; sem cabeçalho, 1ª coluna telefone e 2ª nome (2ª coluna que parece telefone não vira nome); 2000 linhas/200 KB; prévia ou confirmar; `rejected[].reason` = `INVALID_PHONE` | `TOO_MANY_ROWS`.
- **Mensagem**: texto puro. Vários tipos no mesmo lote = UMA mensagem por destinatário (corpo repetido por tipo, mais grave primeiro, separado por linha tracejada); quem tem nome abre com `Olá, <nome>!` (uma vez); rodapé `Aviso interno automático do SGA.`. O texto é cortado em 4000 caracteres (limite do WhatsApp é 4096) mantendo o rodapé.
- **Fila e worker** (`captacao_notif_wa_outbox`, `notificacaoWhatsappWorker.ts`): mesmas regras do e-mail interno (só envia se habilitado e dentro da janela; UMA linha por vez com claim `FOR UPDATE SKIP LOCKED`; espera aleatória entre envios, nunca com linha em SENDING; teto/hora contado no banco; backoff 1/5/15/60 min, FAILED na 5ª falha; presos em SENDING recuperados; varredura por empresa a cada 30 s). `lastError` guarda só o código (`safeErrorCode`). O telefone completo e o texto são apagados no SENT; **no FAILED ficam guardados para o reenvio manual** (sem isso `reenviar` nunca funcionaria); o histórico mostra só o telefone mascarado (`5582*****8888`). Telefone e nome nunca vão para log nem auditoria.
- **Disparo**: `WhatsappEstoqueNotifier` entra no job de estoque quando `isWhatsAppEnabled()` (o job agora liga com webhook, SMTP ou Evolution). Ao LIGAR a chave (false -> true) os tipos já críticos são enfileirados na hora, com a mesma trava anti-duplicação do e-mail (não repete se há aviso WhatsApp PENDING/SENDING/SENT dentro da janela `ESTOQUE_ALERTA_REPETIR_HORAS`); a lógica é compartilhada com o e-mail (`notificacaoAoLigar.ts`).
- **Rotas** (prefixo `/api/admin/captacao/notificacoes-internas/whatsapp`, mesmo guard do e-mail; escritas exigem operador identificado): `GET /status`; `GET|PUT /config`; `GET|POST /destinatarios`, `POST /destinatarios/importar-csv` (`{csv, modo}`, rate limit 10/10 min), `PATCH|DELETE /destinatarios/:id`; `POST /teste` (`{telefone}`, síncrono, marcado `[TESTE]`, usa o nome cadastrado do número; 400 telefone inválido, 503 `WHATSAPP_DISABLED`, 502 `SEND_FAILED` com `reason` (só o código, como no e-mail); rate limit 5/10 min); `GET /historico` (paginado, filtro `status`); `POST /historico/:id/reenviar` (409 `INVALID_TRANSITION` | `CONTENT_EXPIRED`; 503 `WHATSAPP_DISABLED`). As cotas de rate limit são próprias do WhatsApp (separadas das do e-mail).
- **Auditoria** (só nomes de campos e contagens, nunca telefones/nomes): `UPDATE_WHATSAPP_NOTIFICATION_CONFIG`, `ADD_WHATSAPP_NOTIFICATION_RECIPIENTS`, `REMOVE_WHATSAPP_NOTIFICATION_RECIPIENT`, `RESEND_WHATSAPP_NOTIFICATION`.
- **Limites conhecidos**: o número é um só (instância da Evolution no env) para todas as empresas; o teto/hora é por empresa, não por instância. O estado de dedupe do job de estoque continua em memória. Linhas SENT/FAILED do outbox WhatsApp ainda não têm varredura de retenção (FAILED guarda telefone e texto até o reenvio ou a limpeza manual). Não há verificação de que o número tem WhatsApp nem leitura de status de entrega; "SENT" significa que a Evolution aceitou o envio.

## Convocação automática de doadores por WhatsApp (estoque crítico)

Além da convocação manual (`POST /hemovida/convocacoes`), o alerta de estoque pode convocar os doadores sozinho.

- **Liga/desliga:** pela tela (Notificações do Sistema → WhatsApp), por empresa, na tabela `captacao_convocacao_auto_config` (sem linha = desligada). Rotas `GET/PUT /api/admin/captacao/notificacoes-internas/whatsapp/convocacao-automatica` (permissão `sistema.notificacoes.gerir`; PUT `{ enabled, dddPrioritario, agendaId? }`; resposta `{ enabled, dddPrioritario, agendaId, agenda, bloqueio, agendasElegiveis, updatedAt, whatsappConfigured }`; auditoria `UPDATE_CONVOCACAO_AUTOMATICA`, só nomes de campos). Além da chave, exige Evolution configurada no env e fora do modo demo (`HEMOVIDA_DEMO`). Roda na empresa gestora (`ESTOQUE_ALERTA_EMPRESA_ID`). **Ao ligar não se envia nada na hora:** o próximo ciclo do job de estoque convoca os tipos que estiverem críticos.
- **Quando:** o job de estoque (a cada `ESTOQUE_ALERTA_INTERVAL_MS`) já deduplica: só dispara quando o tipo entra/piora em crítico e, enquanto continua crítico, a cada `ESTOQUE_ALERTA_REPETIR_HORAS` (6 h). Não é a cada rodada. Além disso, o cooldown por doador (`HEMOVIDA_CONVOCACAO_COOLDOWN_DIAS`, 7) evita falar com a mesma pessoa de novo.
- **Quem:** modo `TODOS` — doadores de tipo compatível, aptos (`INTERVALO CUMPRIDO`), com WhatsApp válido e fora do cooldown, até 500 por convocação.
- **Ordem da fila (quem tem mais chance de vir primeiro):** 1) mesmo tipo do estoque em falta; 2) DDD prioritário (configurado na tela, padrão `79`; vazio = sem prioridade); 3) mais doações nos últimos 12 meses; 4) mais doações no total; 5) registro (desempate estável). O mesmo vale para a convocação manual em modo `TODOS`. Os envios são gravados nessa ordem e o worker os reivindica por `created_at, id`.
- **Ritmo:** só enfileira; o `convocacaoWorker` envia com teto por hora (`HEMOVIDA_CONVOCACAO_MAX_PER_HOUR`, 60) e pausa (`HEMOVIDA_CONVOCACAO_INTERVALO_MS`).
- **Falhas:** o notifier nunca lança (não faz o job repetir e-mail/WhatsApp interno). `SEM_DESTINATARIOS`, `ESTOQUE_NAO_CRITICO` e demo são tratados como normais. Logs só com tipo e código, sem nome/telefone.

### Agenda e link de agendamento da convocação (migration `20261226000001_hemovida_convocacao_agenda_restrict`)

- **Agenda obrigatória.** `POST /hemovida/convocacoes` exige `agendaId`; a agenda precisa ser **convocável** na empresa do token: existe nela (de outra empresa = inexistente),
  `ACTIVE` e, se for de campanha, campanha de público aberto e oferecendo vagas agora (status/período/janela de inscrição, a mesma regra da oferta pública). Senão 422
  `{ code: "AGENDA_INDISPONIVEL", fields: { agendaId }, motivo: NAO_ENCONTRADA | INATIVA | CAMPANHA_FECHADA | FORA_DA_JANELA }`. `GET /hemovida/convocacoes/agendas`
  (gerir OU disparar) lista só as convocáveis: `{ data: [{ id, slug, name, unidade, campanha: { nome } | null }] }`.
- **Convocação automática.** `agendaId` ausente mantém a salva; `null` só com `enabled=false`; ligada sem agenda => 400; agenda não convocável => 422 (mesmo corpo).
  `bloqueio` no GET: `AGENDA_AUSENTE` | `AGENDA_INDISPONIVEL` | null. O job, ligado sem agenda convocável, não convoca e loga `AGENDA_NAO_CONFIGURADA` / `AGENDA_INDISPONIVEL`
  no máximo 1x/hora por empresa.
- **FKs RESTRICT.** Agenda com convocação (ou configurada na automática) não é excluída: 409 `AGENDA_EM_CONVOCACAO` (inative-a). As colunas seguem nullable (legado NULL).
- **Link da resposta SIM.** Token de 32 bytes base64url; no banco só o sha256 (`hemovida_convocacao_conversa.link_token_hash`) e `link_expira_em` (7 dias), gravados na
  transação da mensagem. O token em claro só existe no texto da resposta (apagado no SENT/FAILED). URL: `<origem de CAPTACAO_PUBLIC_BASE_URL>/#/agendar/<agenda>?empresa=<empresa>&cv=<token>`.
  Agenda que deixou de ser convocável (ou sem `CAPTACAO_PUBLIC_BASE_URL`) => `RESPOSTA_SIM_SEM_AGENDA` com a vitrine `<origem>/#/agendar?empresa=<empresa>`.
- **Prefill público.** `GET /api/public/captacao/e/:empresa/convocacao/:token` (rate limit por rede, 30/10 min) -> `{ agendaSlug, prefill: { name?, phone?, birthDate? } }`
  lido do espelho (telefone com o ajuste da empresa; sem CPF/e-mail, que o espelho não tem); doador fora do espelho => `prefill: {}`. Token inválido, expirado, de outra empresa
  ou de convocação sem agenda => sempre o mesmo 404 `{ error: "Link inválido ou expirado", code: "LINK_INVALIDO" }`.
- **Prévia** (`GET /hemovida/doadores/contagem`): `bloqueados` por tipo e no total e `mensagemExemplo` (texto real do envio com o nome fictício "Maria").
- **Histórico.** Resumo e detalhe ganham `agenda: { id, name } | null` e `respostas` (contagem por estado da conversa); `contadores` contam só envios `CONVOCACAO`; cada envio
  do detalhe traz `tipo` e `conversaEstado` (só no envio de CONVOCACAO). Nunca o texto do doador nem o motivo do bloqueio.
