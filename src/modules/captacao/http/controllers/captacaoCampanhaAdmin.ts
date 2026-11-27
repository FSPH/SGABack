import * as service from "../../application/captacaoCampanhaAdmin.ts";
import { withCaptacaoErrors, readJson } from "../../application/captacaoErrors.ts";
import { actor, idParam } from "./captacaoAdmin.ts";

/** Controller fino das campanhas da Captação (só gestão): lê HTTP, delega ao service, devolve JSON. */
export const CaptacaoCampanhaAdminController = {
  list: withCaptacaoErrors(async (c) => c.json(await service.listCampaigns(c.req.query(), actor(c)))),

  get: withCaptacaoErrors(async (c) => c.json(await service.getCampaign(idParam(c), actor(c)))),

  create: withCaptacaoErrors(async (c) => c.json(await service.createCampaign(await readJson(c), actor(c)), 201)),

  update: withCaptacaoErrors(async (c) => c.json(await service.updateCampaign(idParam(c), await readJson(c), actor(c)))),

  setStatus: withCaptacaoErrors(async (c) => c.json(await service.changeCampaignStatus(idParam(c), await readJson(c), actor(c)))),

  remove: withCaptacaoErrors(async (c) => {
    await service.deleteCampaign(idParam(c), actor(c));
    return c.json({ success: true });
  }),

  linkAgenda: withCaptacaoErrors(async (c) =>
    c.json(await service.linkCampaignAgenda(idParam(c), Number(c.req.param("agendaId")), actor(c))),
  ),

  unlinkAgenda: withCaptacaoErrors(async (c) =>
    c.json(await service.unlinkCampaignAgenda(idParam(c), Number(c.req.param("agendaId")), actor(c))),
  ),

  generateAgenda: withCaptacaoErrors(async (c) =>
    c.json(await service.generateCampaignAgenda(idParam(c), await readJson(c), actor(c)), 201),
  ),
};
