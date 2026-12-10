import * as service from "../../application/captacaoTipoAcaoAdmin.ts";
import { withCaptacaoErrors, readJson } from "../../application/captacaoErrors.ts";
import { actor, idParam } from "./captacaoAdmin.ts";

/** Controller fino dos tipos de ação da Captação (só gestão): lê HTTP, delega ao service, devolve JSON. */
export const CaptacaoTipoAcaoAdminController = {
  list: withCaptacaoErrors(async (c) => c.json(await service.listActionTypes(actor(c)))),

  create: withCaptacaoErrors(async (c) => c.json(await service.createActionType(await readJson(c), actor(c)), 201)),

  update: withCaptacaoErrors(async (c) => c.json(await service.updateActionType(idParam(c), await readJson(c), actor(c)))),

  remove: withCaptacaoErrors(async (c) => c.json(await service.deleteActionType(idParam(c), actor(c)))),
};
