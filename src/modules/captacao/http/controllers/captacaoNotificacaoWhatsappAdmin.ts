import type { Context } from "hono";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";
import * as service from "../../application/captacaoNotificacaoWhatsappAdmin.ts";
import * as convocacaoAuto from "../../application/captacaoConvocacaoAutomaticaAdmin.ts";
import { CaptacaoError, readJson, withCaptacaoErrors } from "../../application/captacaoErrors.ts";

const idParam = (c: Context) => Number(c.req.param("id"));

/** Alterações exigem operador identificado (fail-closed na trilha de auditoria), como as notificações por e-mail. */
function actor(c: Context): service.Actor {
  const userId = getOperatorId(c);
  if (userId == null) throw new CaptacaoError(403, "OPERATOR_NOT_IDENTIFIED", "Operador não identificado; não é possível registrar a alteração");
  return { userId, now: new Date() };
}

/** Controller fino das notificações internas por WhatsApp (rota só-admin; ver routes/captacaoNotificacaoWhatsappAdmin.ts). */
export const CaptacaoNotificacaoWhatsappAdminController = {
  status: withCaptacaoErrors(async (c) => c.json(service.getStatus())),
  getConfig: withCaptacaoErrors(async (c) => c.json(await service.getConfig())),
  updateConfig: withCaptacaoErrors(async (c) => c.json(await service.updateConfig(await readJson(c), actor(c)))),
  listRecipients: withCaptacaoErrors(async (c) => c.json(await service.listRecipients(c.req.query()))),
  addRecipients: withCaptacaoErrors(async (c) => c.json(await service.addRecipients(await readJson(c), actor(c)), 201)),
  importCsv: withCaptacaoErrors(async (c) => c.json(await service.importCsv(await readJson(c), actor(c)))),
  removeRecipient: withCaptacaoErrors(async (c) => {
    await service.removeRecipient(idParam(c), actor(c));
    return c.json({ success: true });
  }),
  updateRecipient: withCaptacaoErrors(async (c) => c.json(await service.updateRecipient(idParam(c), await readJson(c)))),
  sendTest: withCaptacaoErrors(async (c) => c.json(await service.sendTest(await readJson(c), actor(c)))),
  history: withCaptacaoErrors(async (c) => c.json(await service.history(c.req.query()))),
  getConvocacaoAuto: withCaptacaoErrors(async (c) => c.json(await convocacaoAuto.getConvocacaoAuto())),
  updateConvocacaoAuto: withCaptacaoErrors(async (c) => c.json(await convocacaoAuto.updateConvocacaoAuto(await readJson(c), actor(c)))),
  resend: withCaptacaoErrors(async (c) => c.json(await service.resend(idParam(c), actor(c)))),
};
