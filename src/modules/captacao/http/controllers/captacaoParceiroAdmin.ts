import * as service from "../../application/captacaoParceiroAdmin.ts";
import { withCaptacaoErrors, readJson } from "../../application/captacaoErrors.ts";
import { actor, idParam } from "./captacaoAdmin.ts";

/** Controller fino dos parceiros da Captação (só gestão): lê HTTP, delega ao service, devolve JSON. */
export const CaptacaoParceiroAdminController = {
  list: withCaptacaoErrors(async (c) => c.json(await service.listPartners(c.req.query(), actor(c)))),

  create: withCaptacaoErrors(async (c) => c.json(await service.createPartner(await readJson(c), actor(c)), 201)),

  update: withCaptacaoErrors(async (c) => c.json(await service.updatePartner(idParam(c), await readJson(c), actor(c)))),

  remove: withCaptacaoErrors(async (c) => c.json(await service.deletePartner(idParam(c), actor(c)))),
};
