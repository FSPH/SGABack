import { Hono } from "hono";
import { CaptacaoNotificacaoWhatsappAdminController as ctl } from "../controllers/captacaoNotificacaoWhatsappAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { createRateLimiter, rateLimitByIp } from "../../../../platform/http/rateLimit.ts";

/**
 * Notificações internas por WhatsApp, montadas por routes/captacaoNotificacaoAdmin.ts em /whatsapp, DENTRO do router do e-mail:
 * herdam o guard `sistema.notificacoes.gerir` (só administrador; qualquer outra permissão => 403), que vem antes dos limitadores.
 * Teste de envio e importação CSV têm limite por rede (cotas próprias, separadas das do e-mail).
 */
const whatsapp = new Hono();

export const whatsappTestLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 5 });
export const whatsappImportLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });

whatsapp.get("/status", ctl.status);
whatsapp.get("/config", ctl.getConfig);
whatsapp.put("/config", ctl.updateConfig);

whatsapp.get("/destinatarios", ctl.listRecipients);
whatsapp.post("/destinatarios", ctl.addRecipients);
whatsapp.post("/destinatarios/importar-csv", rateLimitByIp(whatsappImportLimiter, "notif-wa-import"), ctl.importCsv);
whatsapp.patch("/destinatarios/:id", requireNumericId, ctl.updateRecipient);
whatsapp.delete("/destinatarios/:id", requireNumericId, ctl.removeRecipient);

whatsapp.post("/teste", rateLimitByIp(whatsappTestLimiter, "notif-wa-teste"), ctl.sendTest);

// Convocação automática de doadores (liga/desliga + DDD prioritário).
whatsapp.get("/convocacao-automatica", ctl.getConvocacaoAuto);
whatsapp.put("/convocacao-automatica", ctl.updateConvocacaoAuto);

whatsapp.get("/historico", ctl.history);
whatsapp.post("/historico/:id/reenviar", requireNumericId, ctl.resend);

export default whatsapp;
