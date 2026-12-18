import type { Context } from "hono";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";
import * as service from "../../application/captacaoNotificacaoAdmin.ts";
import { CaptacaoError, readJson, withCaptacaoErrors } from "../../application/captacaoErrors.ts";

const idParam = (c: Context) => Number(c.req.param("id"));

/** Alterações exigem operador identificado (fail-closed na trilha de auditoria), como o consentimento global. */
function actor(c: Context): service.Actor {
  const userId = getOperatorId(c);
  if (userId == null) throw new CaptacaoError(403, "OPERATOR_NOT_IDENTIFIED", "Operador não identificado; não é possível registrar a alteração");
  return { userId, now: new Date() };
}

/** Controller fino das notificações internas (rota só-admin; ver routes/captacaoNotificacaoAdmin.ts). */
export const CaptacaoNotificacaoAdminController = {
  getConfig: withCaptacaoErrors(async (c) => c.json(await service.getConfig())),
  updateConfig: withCaptacaoErrors(async (c) => c.json(await service.updateConfig(await readJson(c), actor(c)))),
  listRecipients: withCaptacaoErrors(async (c) => c.json(await service.listRecipients(c.req.query()))),
  addRecipients: withCaptacaoErrors(async (c) => c.json(await service.addRecipients(await readJson(c), actor(c)), 201)),
  importUsers: withCaptacaoErrors(async (c) => c.json(await service.importUsers(await readJson(c).catch(() => ({})), actor(c)))),
  importCsv: withCaptacaoErrors(async (c) => c.json(await service.importCsv(await readJson(c), actor(c)))),
  removeRecipient: withCaptacaoErrors(async (c) => {
    await service.removeRecipient(idParam(c), actor(c));
    return c.json({ success: true });
  }),
  setOptOut: withCaptacaoErrors(async (c) => c.json(await service.setRecipientOptOut(idParam(c), await readJson(c)))),
  sendTest: withCaptacaoErrors(async (c) => c.json(await service.sendTest(await readJson(c), actor(c)))),
  history: withCaptacaoErrors(async (c) => c.json(await service.history(c.req.query()))),
  resend: withCaptacaoErrors(async (c) => c.json(await service.resend(idParam(c), actor(c)))),
};
