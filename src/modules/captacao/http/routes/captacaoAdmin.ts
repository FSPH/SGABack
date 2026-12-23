import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CaptacaoAdminController as ctl } from "../controllers/captacaoAdmin.ts";
import { HemovidaController as hemovida } from "../controllers/hemovidaController.ts";
import { HemovidaConvocacaoController as convocacoes } from "../controllers/hemovidaConvocacaoController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import campanhas from "./captacaoCampanhaAdmin.ts";
import parceiros from "./captacaoParceiroAdmin.ts";
import tiposAcao from "./captacaoTipoAcaoAdmin.ts";
import pagina from "./captacaoPaginaAdmin.ts";
import notificacoes from "./captacaoNotificacaoAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import {
  PERM as P,
  captacaoLevelMiddleware,
  requireAnyPermission as anyOf,
  requireCaptacaoAccess,
  requireManagementAny,
  requirePermission as perm,
} from "../middleware/guards.ts";

/**
 * Admin da Captação, montado em /api/admin/captacao ANTES do router /api/admin (ver app.ts): a cadeia de autorização é só esta
 * (authMiddleware + guards por PERMISSÃO de domain/permissions.ts) e não herda a do router admin da Chamada. O módulo expõe dados
 * pessoais e de saúde (respostas da triagem): nada é aberto a quem só tem acesso à aplicação. O csrfOriginGuard de /api/admin/* cobre as mutações.
 * Tudo é da EMPRESA do token (db() escopado): id de outra empresa responde 404, como inexistente.
 *
 * Escopo (decisão do controlador, registrada em docs/captacao.md): dentro da empresa, TODO gestor vê e gerencia TODAS as
 * agendas e agendamentos, de qualquer unidade. Não há filtro por unidade do operador; o `unitId` da
 * agenda é só classificação. Mudar isso exige um requisito novo (escopo por unidade no authz externo).
 */
const captacaoAdmin = new Hono();

/**
 * RBAC (a matriz de captacaoAdmin.permissions.test.ts garante que TODA rota tem sua permissão; rota nova sem mapeamento falha lá):
 *  - atendimento (`captacao.atendimento`) alcança SOMENTE o check-in do dia: lista do dia, busca do dia e troca de presença;
 *  - consentimento global: só `sistema.consentimento.gerir` (administrador; nunca concedida pelo perfil da Captação);
 *  - o resto exige a permissão de gestão do recurso. Default do router: alguma permissão da Captação (fail-closed: sem nenhuma, 403).
 */

/** Maior corpo legítimo: questionário com 50 perguntas x 30 opções + regras (bem abaixo de 256 KB). */
const MAX_BODY_BYTES = 256 * 1024;

// bodyLimit só para métodos com corpo (GET/DELETE/HEAD não têm corpo; undici lança TypeError ao tentar clonar o Request vazio).
captacaoAdmin.use(async (c, next) => {
  const { method } = c.req;
  if (method === "GET" || method === "DELETE" || method === "HEAD") return next();
  return bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
  })(c, next);
});
captacaoAdmin.use(authMiddleware);

// ── Consentimento global da empresa (Admin > Configurações) ───────────────────
// Registrado ANTES do guard geral da Captação: só `sistema.consentimento.gerir` alcança (gestão e atendimento recebem 403).
// Qualquer outro método neste path também exige a permissão e cai em 404. Fonte de permissões fora do ar => 503 (fail-closed).
captacaoAdmin.use("/consent-config", perm(P.CONSENTIMENTO_GERIR));
captacaoAdmin.get("/consent-config", ctl.getConsentConfig);
captacaoAdmin.put("/consent-config", ctl.updateConsentConfig);

// ── Notificações internas por e-mail (só administrador: `sistema.notificacoes.gerir`) ─────────────────────────
// Também ANTES do guard geral: gestão e atendimento da Captação recebem 403.
captacaoAdmin.route("/notificacoes-internas", notificacoes);

captacaoAdmin.use(requireCaptacaoAccess);
captacaoAdmin.use(captacaoLevelMiddleware);

// ── Campanhas, parceiros, tipos de ação e página (cada router exige a própria permissão de gestão) ──
captacaoAdmin.route("/campanhas", campanhas);
captacaoAdmin.route("/parceiros", parceiros);
captacaoAdmin.route("/tipos-acao", tiposAcao);
captacaoAdmin.route("/pagina", pagina);

// ── Agendas ───────────────────────────────────────────────────────────────────
// Leitura da configuração (sem dado pessoal): qualquer perfil de gestão (as telas de agendamento/campanha listam agendas).
captacaoAdmin.get("/agendas", requireManagementAny, ctl.listAgendas);
captacaoAdmin.post("/agendas", perm(P.AGENDAS_GERIR), ctl.createAgenda);
captacaoAdmin.get("/agendas/:id", requireManagementAny, requireNumericId, ctl.getAgenda);
captacaoAdmin.put("/agendas/:id", perm(P.AGENDAS_GERIR), requireNumericId, ctl.updateAgenda);
captacaoAdmin.delete("/agendas/:id", perm(P.AGENDAS_GERIR), requireNumericId, ctl.deleteAgenda);
captacaoAdmin.put("/agendas/:id/regras", perm(P.AGENDAS_GERIR), requireNumericId, ctl.replaceRegras);
captacaoAdmin.put("/agendas/:id/bloqueios", perm(P.AGENDAS_GERIR), requireNumericId, ctl.replaceBloqueios);
captacaoAdmin.get("/agendas/:id/preview", perm(P.AGENDAS_GERIR), requireNumericId, ctl.preview);

// ── Questionário (rascunho editável; publicado imutável) ───────────────────────
captacaoAdmin.get("/agendas/:id/questionario", perm(P.AGENDAS_GERIR), requireNumericId, ctl.getQuestionnaire);
captacaoAdmin.put("/agendas/:id/questionario", perm(P.AGENDAS_GERIR), requireNumericId, ctl.saveQuestionnaire);
captacaoAdmin.post("/agendas/:id/questionario/publicar", perm(P.AGENDAS_GERIR), requireNumericId, ctl.publishQuestionnaire);

// ── Agendamentos ──────────────────────────────────────────────────────────────
const readBookings = anyOf(P.AGENDAMENTOS_LER, P.AGENDAMENTOS_GERIR);
/** Check-in do dia: o perfil de atendimento alcança estas 3 rotas (e só elas); quem lê/gere agendamentos também. */
const attendance = anyOf(P.ATENDIMENTO, P.AGENDAMENTOS_LER, P.AGENDAMENTOS_GERIR);
captacaoAdmin.get("/agendas/:id/agendamentos", readBookings, requireNumericId, ctl.listAppointments);
/** "Agendados do dia": todas as agendas, filtrado por data/unidade/serviço/status/busca. Antes de /agendamentos/:id. [atendimento] */
captacaoAdmin.get("/agendamentos", attendance, ctl.listDayAppointments);
/** Calendário (Dia/Semana/Mês): SÓ gestão (fora do atendimento). Antes de /agendamentos/:id. */
captacaoAdmin.get("/agendamentos/calendario/resumo", readBookings, ctl.calendarSummary);
captacaoAdmin.get("/agendamentos/calendario/itens", readBookings, ctl.calendarItems);
/** Mesma listagem com busca por nome/CPF/e-mail: `q` no CORPO (nunca na URL, que vai para o log). [atendimento] */
captacaoAdmin.post("/agendamentos/dia/busca", attendance, ctl.searchDayAppointments);
/** Busca por titular (CPF/e-mail no corpo, nunca na URL) em todas as agendas. */
captacaoAdmin.post("/agendamentos/busca", perm(P.AGENDAMENTOS_GERIR), ctl.searchByPerson);
/** Cadastro de doador reutilizável (par CPF + e-mail no corpo): consulta de metadados e exclusão. */
captacaoAdmin.post("/doadores/busca", perm(P.DOADORES_GERIR), ctl.searchDonorProfile);
captacaoAdmin.post("/doadores/excluir", perm(P.DOADORES_GERIR), ctl.eraseDonorProfile);
/** Detalhe (inclui as respostas do questionário = dado de saúde): exige gerir, não basta ler. */
captacaoAdmin.get("/agendamentos/:id", perm(P.AGENDAMENTOS_GERIR), requireNumericId, ctl.getAppointment);
captacaoAdmin.post("/agendamentos/:id/cancelar", perm(P.AGENDAMENTOS_GERIR), requireNumericId, ctl.cancelAppointment);
/** Abuso: cancela os AGENDADO futuros da mesma agenda vindos da mesma rede (ipHash) deste agendamento. */
captacaoAdmin.post("/agendamentos/:id/cancelar-mesmo-ip", perm(P.AGENDAMENTOS_GERIR), requireNumericId, ctl.cancelSameIp);
/** Presença (COMPARECEU/FALTOU): o atendimento só age no dia de hoje (conferido no service). [atendimento] */
captacaoAdmin.patch("/agendamentos/:id/status", anyOf(P.ATENDIMENTO, P.AGENDAMENTOS_GERIR), requireNumericId, ctl.setAttendance);
/** LGPD: "excluir" = anonimizar (o registro fica para estatística, sem dado pessoal). */
captacaoAdmin.delete("/agendamentos/:id", perm(P.AGENDAMENTOS_GERIR), requireNumericId, ctl.anonymizeAppointment);

// ── E-mails (outbox) ──────────────────────────────────────────────────────────
captacaoAdmin.post("/emails/:id/reenviar", perm(P.AGENDAMENTOS_GERIR), requireNumericId, ctl.resendEmail);

// ── Hemovida (convocação de doadores) ─────────────────────────────────────────
// Exige captacao.agendamentos.gerir (dados do hemovida são sensíveis), salvo as leituras do fluxo de convocação (gerir OU disparar).
// /exportar.csv deve vir ANTES de /:id para não ser capturado pelo param.
/** Leituras do fluxo de convocação (estoque que abre o diálogo + lista/contagem/status do espelho): gerir OU disparar. */
const readDonorsForConvocation = anyOf(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR);
/** Estoque: a página de estoque carrega antes de abrir o diálogo de convocação (quem só dispara precisa ler). */
captacaoAdmin.get("/hemovida/estoque", readDonorsForConvocation, hemovida.getEstoque);
captacaoAdmin.get("/hemovida/estoque/criticos", readDonorsForConvocation, hemovida.getEstoqueCriticos);
/**
 * Parâmetros das faixas de estoque DA EMPRESA (hemovida_estoque_param, 8 linhas semeadas no 1º acesso): leitura e UPDATE parcial.
 * O módulo comercial da Captação já corta estas rotas (a permissão é intersectada com os entitlements). O id é validado no controller.
 */
captacaoAdmin.get("/hemovida/params", perm(P.AGENDAMENTOS_GERIR), hemovida.getParams);
captacaoAdmin.patch("/hemovida/params/:id", perm(P.AGENDAMENTOS_GERIR), hemovida.patchParam);
/** Textos de WhatsApp personalizados por empresa (hemovida_mensagem_template): leitura e UPDATE parcial. */
captacaoAdmin.get("/hemovida/mensagens", perm(P.AGENDAMENTOS_GERIR), hemovida.getMensagemTemplate);
captacaoAdmin.get("/hemovida/mensagens/modelo", perm(P.AGENDAMENTOS_GERIR), hemovida.getMensagemModelo);
captacaoAdmin.patch("/hemovida/mensagens", perm(P.AGENDAMENTOS_GERIR), hemovida.patchMensagemTemplate);
captacaoAdmin.get("/hemovida/doadores/exportar.csv", perm(P.AGENDAMENTOS_GERIR), hemovida.exportCsv);
/** Lista do espelho: a tela de doadores (gerir) e o passo 2 do diálogo de convocação (disparar). */
captacaoAdmin.get("/hemovida/doadores", readDonorsForConvocation, hemovida.listDonors);
/**
 * Espelho de doadores (Postgres): rotas LITERAIS antes das de `/doadores/:id/...`. contagem = prévia da convocação por tipo compatível
 * (diálogo, uma chamada); sync = status (GET) e sync manual (POST: 202/409/429).
 * Leituras usadas pelo diálogo de convocação (lista, contagem, status): gestão de agendamentos OU quem dispara a convocação.
 * O sync manual (carga cheia do legado) e o resto da tela de doadores (export, ajustes, contatos) seguem só com AGENDAMENTOS_GERIR.
 */
captacaoAdmin.get("/hemovida/doadores/contagem", readDonorsForConvocation, hemovida.contagem);
captacaoAdmin.get("/hemovida/doadores/sync", readDonorsForConvocation, hemovida.syncStatus);
captacaoAdmin.post("/hemovida/doadores/sync", perm(P.AGENDAMENTOS_GERIR), hemovida.syncForcar);
captacaoAdmin.put("/hemovida/doadores/:id/telefone", perm(P.AGENDAMENTOS_GERIR), hemovida.updatePhone);
captacaoAdmin.delete("/hemovida/doadores/:id/telefone", perm(P.AGENDAMENTOS_GERIR), hemovida.deletePhone);
captacaoAdmin.post("/hemovida/doadores/:id/contato", perm(P.AGENDAMENTOS_GERIR), hemovida.markContacted);
captacaoAdmin.delete("/hemovida/doadores/:id/contato", perm(P.AGENDAMENTOS_GERIR), hemovida.unmarkContacted);
/**
 * Convocação por WhatsApp: o POST só enfileira (202), o envio é do convocacaoWorker. A rota aceita disparar OU gerir: o convite
 * individual da tela de doadores (gerir) usa o mesmo endpoint; a convocação em massa exige disparar (conferido no controller).
 */
captacaoAdmin.post("/hemovida/convocacoes", anyOf(P.CHAMADAS_DISPARAR, P.AGENDAMENTOS_GERIR), convocacoes.convocar);
captacaoAdmin.get("/hemovida/convocacoes", perm(P.CHAMADAS_DISPARAR), convocacoes.listar);
/** Agendas convocáveis (select do diálogo): gerir OU disparar, como as outras leituras do fluxo de convocação. ANTES de `/:id`. */
captacaoAdmin.get("/hemovida/convocacoes/agendas", readDonorsForConvocation, convocacoes.agendas);
captacaoAdmin.get("/hemovida/convocacoes/:id", perm(P.CHAMADAS_DISPARAR), requireNumericId, convocacoes.detalhe);

export default captacaoAdmin;
