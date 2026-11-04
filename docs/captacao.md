# Módulo Captação: decisões registradas

Decisões do controlador (instituição) que definem o comportamento do módulo. Variáveis de ambiente
estão em `.env.example`.

## Perfis e guard: gestão e atendimento

O acesso vem dos links da aplicação (id 9) cadastrados no barramento, via `authMiddleware` +
`requireCaptacaoByLevel` (`src/utils/requireAdmin.ts`, `src/routes/captacaoAdmin.ts`). O guard grava o nível
em `c.get("captacaoLevel")` (`"gestao"` | `"atendimento"`). Igualdade exata de rota, fail-closed (dúvida ou
barramento fora do ar: 403/503).

| Nível | Rotas do barramento a cadastrar | O que pode |
|---|---|---|
| Gestão | `/captacao` (alias `/capitacao`), `/admin`, `/administrador` | Tudo no módulo (e também o check-in) |
| Atendimento | `/captacao/atendimento` (alias `/capitacao/atendimento`) | SOMENTE: `GET /agendamentos`, `POST /agendamentos/dia/busca`, `PATCH /agendamentos/:id/status` |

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
- **Check-in** (`PATCH /agendamentos/:id/status`): atendimento só marca `COMPARECEU`/`FALTOU` a partir de
  `AGENDADO` e só se `slotDate` é hoje no fuso da agenda (senão `409 OUTSIDE_ATTENDANCE_DAY`; já marcado ou
  outro status: `409 INVALID_TRANSITION`). Gestão corrige qualquer data e reverte a presença.

## Auditoria

Toda leitura/ação grava em `captacao_audit_log` (só ids, nunca nome, e-mail, CPF ou termo buscado):
`LIST_APPOINTMENTS` (lista do dia sem busca e por agenda), `PERSON_SEARCH` (qualquer busca: nome, CPF ou
e-mail, em `dia/busca` e em `agendamentos/busca`), `VIEW_APPOINTMENT`, `CANCEL_APPOINTMENT`,
`BULK_CANCEL_BY_IP`, `SET_ATTENDANCE`, `RESEND_EMAIL`, `ANONYMIZE_APPOINTMENT`. `SET_ATTENDANCE` grava
`agendaId` e roda na mesma transação do update de status (sem presença sem trilha). Falha de auditoria
propaga (fail-closed).

## Confirmação por e-mail (double opt-in)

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
   O CAPTCHA foi descartado pelo controlador: a defesa contra abuso é o double opt-in + os limites abaixo.

## Duplicidade: resposta pública uniforme

A mesma pessoa (personKey: CPF, se informado, senão o e-mail canônico) só tem um agendamento ativo por
agenda/dia. Quando alguém tenta de novo, o POST **não** responde mais `409 ALREADY_BOOKED`: devolve o mesmo
`201` "verifique seu e-mail" de um pedido novo (mesmo formato, horário e prazo calculados igual), sem criar
registro e sem gerar token. Assim, quem só conhece o CPF (ou o e-mail) de alguém não descobre se essa pessoa
já agendou naquele dia.

- A duplicidade só é decidida depois das mesmas checagens de um pedido novo (teto por rede, vaga do horário,
  orçamento de e-mail do endereço informado), para que o resultado não vire um oráculo.
- O titular recebe um aviso (`DUPLICATE_ATTEMPT`, sem token, sem nome e sem nada do novo pedido) no e-mail
  do agendamento **existente**, dentro dos tetos. Se o teto daquele endereço estourou, o aviso fica `SKIPPED`
  e a resposta continua a mesma.
- Corrida pega pelo índice parcial (P2002) também devolve a resposta uniforme, sem e-mail.
- Contrato: o site deve tratar todo `201` como "verifique seu e-mail". O código `ALREADY_BOOKED` não existe mais.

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
  sem aviso de privacidade ou sem os textos de consentimento que ela exige.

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

## Limitação conhecida: CPF opcional

Com `requiredFields.cpf = OPTIONAL`, a regra "uma vez por pessoa/dia" depende do que o doador informa: a
personKey é o CPF quando ele vem e o e-mail canônico quando não vem. A mesma pessoa pode, portanto, agendar
duas vezes no mesmo dia (uma com CPF, outra sem; ou sem CPF com dois e-mails diferentes). O teto por rede
(`CAPTACAO_MAX_PER_IP_DAY`) e o double opt-in (cada pedido precisa de uma caixa de e-mail real) limitam o
abuso, mas não o impedem. Para a regra valer de verdade, a agenda deve pedir o CPF como `REQUIRED`. Não
há mudança de comportamento: é decisão de configuração do controlador por agenda.

## Idade, menores e consentimentos

- `minAge`/`maxAge` por agenda (0..120, min <= max). A idade é contada em anos completos no dia local do
  horário (fuso da agenda). Fora da faixa: `422 INELIGIBLE` genérico, e nada é gravado.
- Sem `acceptsMinors` (e com `minAge` nulo ou >= 18), o mínimo efetivo é 18 sempre que existe alguma
  política de idade. Agenda sem nenhum limite e sem `acceptsMinors` não faz checagem de idade.
- Havendo política de idade, a data de nascimento é sempre `REQUIRED`.
- Agenda que aceita menores (`acceptsMinors` ou `minAge < 18`) exige `guardianConsentText` quando ACTIVE.
  Doador menor de 18 precisa enviar `guardianConsent: true`. O agendamento grava `guardian_consent_at`
  e o sha256 do texto.
- Agenda com questionário publicado exige `healthConsentText` quando ACTIVE. O doador envia
  `healthConsent: true`, e o agendamento grava `health_consent_at` e o sha256 do texto.
- Aviso de privacidade, consentimento de saúde e autorização do responsável ficam sob a mesma
  `consentVersion`. Mudar qualquer um deles sobe a versão, que é gravada (imutável) em
  `captacao_consent_versions` com `kind` = PRIVACY | HEALTH | GUARDIAN.
