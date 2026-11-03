import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CaptacaoAdminController as ctl } from "../controllers/captacaoAdmin.ts";
import authMiddleware from "../utils/authMiddleware.ts";
import { requireNumericId } from "../utils/params.ts";
import requireAdmin from "../utils/requireAdmin.ts";

/**
 * Admin da Captação, montado em /api/admin/captacao ANTES do router /api/admin (ver app.ts): a cadeia
 * de autorização é só esta (authMiddleware + requireAdmin) e não herda a allowlist de leitura de
 * routes/admin.ts. requireAdmin em TUDO (inclusive leituras): o módulo expõe dados pessoais e de saúde
 * (respostas da triagem), então vale o menor privilégio. O csrfOriginGuard de /api/admin/* cobre as mutações.
 *
 * Escopo (decisão do controlador, registrada em docs/captacao.md): TODO admin vê e gerencia TODAS as
 * agendas e agendamentos, de qualquer unidade. Não há filtro por unidade do operador; o `unitId` da
 * agenda é só classificação. Mudar isso exige um requisito novo (escopo por unidade no authz externo).
 */
const captacaoAdmin = new Hono();

/** Maior corpo legítimo: questionário com 50 perguntas x 30 opções + regras (bem abaixo de 256 KB). */
const MAX_BODY_BYTES = 256 * 1024;

captacaoAdmin.use(
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
  }),
);
captacaoAdmin.use(authMiddleware);
captacaoAdmin.use(requireAdmin);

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
/** Busca por titular (CPF/e-mail no corpo, nunca na URL) em todas as agendas. */
captacaoAdmin.post("/agendamentos/busca", ctl.searchByPerson);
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
