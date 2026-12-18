import { Hono } from "hono";
import { CaptacaoNotificacaoAdminController as ctl } from "../controllers/captacaoNotificacaoAdmin.ts";
import { PERM as P, requirePermission as perm } from "../middleware/guards.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { createRateLimiter, rateLimitByIp } from "../../../../platform/http/rateLimit.ts";
import whatsapp from "./captacaoNotificacaoWhatsappAdmin.ts";

/**
 * Notificações internas por e-mail, montadas por routes/captacaoAdmin.ts em /notificacoes-internas ANTES do guard geral da Captação:
 * só `sistema.notificacoes.gerir` (administrador) alcança; qualquer outra permissão => 403. O guard vem antes dos limitadores
 * (quem não é admin nem gasta cota). Teste de envio e importação (CSV/usuários) têm limite por rede.
 */
const notificacoes = new Hono();
notificacoes.use(perm(P.NOTIFICACOES_GERIR));

export const testLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 5 });
export const importLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });

notificacoes.get("/config", ctl.getConfig);
notificacoes.put("/config", ctl.updateConfig);

notificacoes.get("/destinatarios", ctl.listRecipients);
notificacoes.post("/destinatarios", ctl.addRecipients);
notificacoes.post("/destinatarios/importar-usuarios", rateLimitByIp(importLimiter, "notif-import"), ctl.importUsers);
notificacoes.post("/destinatarios/importar-csv", rateLimitByIp(importLimiter, "notif-import"), ctl.importCsv);
notificacoes.patch("/destinatarios/:id", requireNumericId, ctl.setOptOut);
notificacoes.delete("/destinatarios/:id", requireNumericId, ctl.removeRecipient);

notificacoes.post("/teste", rateLimitByIp(testLimiter, "notif-teste"), ctl.sendTest);

notificacoes.get("/historico", ctl.history);
notificacoes.post("/historico/:id/reenviar", requireNumericId, ctl.resend);

// WhatsApp: mesmo guard (herdado do use acima), rotas em /whatsapp/*.
notificacoes.route("/whatsapp", whatsapp);

export default notificacoes;
