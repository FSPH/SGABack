import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CaptacaoAdminController as ctl } from "../controllers/captacaoAdmin.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import campanhas from "./captacaoCampanhaAdmin.ts";
import parceiros from "./captacaoParceiroAdmin.ts";
import tiposAcao from "./captacaoTipoAcaoAdmin.ts";
import pagina from "./captacaoPaginaAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import requireAdmin from "../../../../platform/auth/requireAdmin.ts";
import { requireCaptacaoByLevel, type AttendanceRoute } from "../captacaoAuth.ts";

/**
 * Admin da Captação, montado em /api/admin/captacao ANTES do router /api/admin (ver app.ts): a cadeia
 * de autorização é só esta (authMiddleware + requireCaptacao) e não herda a allowlist de leitura de
 * modules/chamada/http/routes/admin.ts. requireCaptacaoByLevel em TUDO (inclusive leituras): exige o link `/captacao` (ou `/admin`) no
 * barramento (gestão), ou `/captacao/atendimento` só nas 3 rotas de check-in; o módulo expõe dados pessoais e de saúde (respostas da triagem), então nada é aberto a quem
 * só tem acesso à aplicação. O csrfOriginGuard de /api/admin/* cobre as mutações.
 *
 * Escopo (decisão do controlador, registrada em docs/captacao.md): TODO admin vê e gerencia TODAS as
 * agendas e agendamentos, de qualquer unidade. Não há filtro por unidade do operador; o `unitId` da
 * agenda é só classificação. Mudar isso exige um requisito novo (escopo por unidade no authz externo).
 */
const captacaoAdmin = new Hono();

/**
 * Dois níveis de perfil (barramento): GESTÃO (`/captacao`|`/capitacao`|`/admin`|`/administrador`) acessa tudo;
 * ATENDIMENTO (`/captacao/atendimento`|`/capitacao/atendimento`) alcança SOMENTE estas três rotas (check-in do
 * dia). Regex ANCORADAS no prefixo de montagem (sufixo forjado nunca casa). A allowlist é a única exceção; qualquer outra rota (inclusive futura) exige gestão (fail-closed).
 */
const ATTENDANCE_ROUTES: readonly AttendanceRoute[] = [
  { method: "GET", path: /^\/api\/admin\/captacao\/agendamentos\/?$/ },
  { method: "POST", path: /^\/api\/admin\/captacao\/agendamentos\/dia\/busca\/?$/ },
  { method: "PATCH", path: /^\/api\/admin\/captacao\/agendamentos\/\d+\/status\/?$/ },
];

/** Maior corpo legítimo: questionário com 50 perguntas x 30 opções + regras (bem abaixo de 256 KB). */
const MAX_BODY_BYTES = 256 * 1024;

captacaoAdmin.use(
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
  }),
);
captacaoAdmin.use(authMiddleware);

// ── Consentimento global (Admin > Configurações) ──────────────────────────────
// SÓ administrador (requireAdmin: link /admin ou /administrador). Registrado ANTES do guard por nível da
// Captação: em Hono o handler que responde encerra a cadeia, então gestão (/captacao) e atendimento NUNCA
// alcançam estas rotas (403), e o guard por nível não é consultado. Qualquer outro método neste path também
// exige admin (o `use` cobre todos) e cai em 404. Barramento fora do ar => 503 (fail-closed).
captacaoAdmin.use("/consent-config", requireAdmin);
captacaoAdmin.get("/consent-config", ctl.getConsentConfig);
captacaoAdmin.put("/consent-config", ctl.updateConsentConfig);

captacaoAdmin.use(requireCaptacaoByLevel(ATTENDANCE_ROUTES));

// ── Campanhas (só gestão: depois do guard por nível, fora da allowlist do atendimento) ──
captacaoAdmin.route("/campanhas", campanhas);

// ── Parceiros (idem: só gestão; o atendimento recebe 403 do guard) ──
captacaoAdmin.route("/parceiros", parceiros);

// ── Tipos de ação das campanhas (idem: só gestão) ──
captacaoAdmin.route("/tipos-acao", tiposAcao);
captacaoAdmin.route("/pagina", pagina);

// ── Agendas ───────────────────────────────────────────────────────────────────
captacaoAdmin.get("/agendas", ctl.listAgendas);
captacaoAdmin.post("/agendas", ctl.createAgenda);
captacaoAdmin.get("/agendas/:id", requireNumericId, ctl.getAgenda);
captacaoAdmin.put("/agendas/:id", requireNumericId, ctl.updateAgenda);
captacaoAdmin.delete("/agendas/:id", requireNumericId, ctl.deleteAgenda);
captacaoAdmin.put("/agendas/:id/regras", requireNumericId, ctl.replaceRegras);
captacaoAdmin.put("/agendas/:id/bloqueios", requireNumericId, ctl.replaceBloqueios);
captacaoAdmin.get("/agendas/:id/preview", requireNumericId, ctl.preview);

// ── Questionário (rascunho editável; publicado imutável) ───────────────────────
captacaoAdmin.get("/agendas/:id/questionario", requireNumericId, ctl.getQuestionnaire);
captacaoAdmin.put("/agendas/:id/questionario", requireNumericId, ctl.saveQuestionnaire);
captacaoAdmin.post("/agendas/:id/questionario/publicar", requireNumericId, ctl.publishQuestionnaire);

// ── Agendamentos ──────────────────────────────────────────────────────────────
captacaoAdmin.get("/agendas/:id/agendamentos", requireNumericId, ctl.listAppointments);
/** "Agendados do dia": todas as agendas, filtrado por data/unidade/serviço/status/busca. Antes de /agendamentos/:id. */
captacaoAdmin.get("/agendamentos", ctl.listDayAppointments);
/** Calendário (Dia/Semana/Mês): SÓ gestão (fora da allowlist do atendimento). Antes de /agendamentos/:id. */
captacaoAdmin.get("/agendamentos/calendario/resumo", ctl.calendarSummary);
captacaoAdmin.get("/agendamentos/calendario/itens", ctl.calendarItems);
/** Mesma listagem com busca por nome/CPF/e-mail: `q` no CORPO (nunca na URL, que vai para o log). */
captacaoAdmin.post("/agendamentos/dia/busca", ctl.searchDayAppointments);
/** Busca por titular (CPF/e-mail no corpo, nunca na URL) em todas as agendas. */
captacaoAdmin.post("/agendamentos/busca", ctl.searchByPerson);
/** Cadastro de doador reutilizável (par CPF + e-mail no corpo): consulta de metadados e exclusão. Só Gestão. */
captacaoAdmin.post("/doadores/busca", ctl.searchDonorProfile);
captacaoAdmin.post("/doadores/excluir", ctl.eraseDonorProfile);
captacaoAdmin.get("/agendamentos/:id", requireNumericId, ctl.getAppointment);
captacaoAdmin.post("/agendamentos/:id/cancelar", requireNumericId, ctl.cancelAppointment);
/** Abuso: cancela os AGENDADO futuros da mesma agenda vindos da mesma rede (ipHash) deste agendamento. */
captacaoAdmin.post("/agendamentos/:id/cancelar-mesmo-ip", requireNumericId, ctl.cancelSameIp);
captacaoAdmin.patch("/agendamentos/:id/status", requireNumericId, ctl.setAttendance);
/** LGPD: "excluir" = anonimizar (o registro fica para estatística, sem dado pessoal). */
captacaoAdmin.delete("/agendamentos/:id", requireNumericId, ctl.anonymizeAppointment);

// ── E-mails (outbox) ──────────────────────────────────────────────────────────
captacaoAdmin.post("/emails/:id/reenviar", requireNumericId, ctl.resendEmail);

export default captacaoAdmin;
