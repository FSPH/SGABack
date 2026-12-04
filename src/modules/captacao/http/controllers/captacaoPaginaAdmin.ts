import * as service from "../../application/captacaoPaginaAdmin.ts";
import { withCaptacaoErrors, readJson } from "../../application/captacaoErrors.ts";
import { actor } from "./captacaoAdmin.ts";

/** Controller fino da Página de agendamento (só gestão). */
export const CaptacaoPaginaAdminController = {
  get: withCaptacaoErrors(async (c) => c.json(await service.getBookingPage(actor(c)))),
  update: withCaptacaoErrors(async (c) => c.json(await service.updateBookingPage(await readJson(c), actor(c)))),
};
