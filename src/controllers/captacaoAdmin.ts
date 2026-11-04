import type { Context } from "hono";
import type { CaptacaoLevel } from "../utils/requireAdmin.ts";
import { getOperatorId } from "../lib/utils.ts";
import * as service from "../services/captacaoAgendaAdmin.ts";
import { readJson, withCaptacaoErrors } from "../services/captacaoErrors.ts";

/** `:id` já validado por requireNumericId na rota. */
const idParam = (c: Context) => Number(c.req.param("id"));
/** Quem age, com que nível e quando (auditoria). Nível ausente => atendimento (o mais restrito). */
const actor = (c: Context): service.Actor => ({
  userId: getOperatorId(c),
  now: new Date(),
  level: (c.get("captacaoLevel") as CaptacaoLevel | undefined) ?? "atendimento",
});

/** Controller fino do admin da Captação: lê HTTP, delega ao service, devolve JSON. */
export const CaptacaoAdminController = {
  listAgendas: withCaptacaoErrors(async (c) => c.json(await service.listAgendas(c.req.query()))),

  getAgenda: withCaptacaoErrors(async (c) => c.json(await service.getAgenda(idParam(c)))),

  createAgenda: withCaptacaoErrors(async (c) => c.json(await service.createAgenda(await readJson(c), new Date()), 201)),

  updateAgenda: withCaptacaoErrors(async (c) => c.json(await service.updateAgenda(idParam(c), await readJson(c), new Date()))),

  deleteAgenda: withCaptacaoErrors(async (c) => {
    await service.deleteAgenda(idParam(c));
    return c.json({ success: true });
  }),

  replaceRegras: withCaptacaoErrors(async (c) => c.json(await service.replaceRegras(idParam(c), await readJson(c)))),

  replaceBloqueios: withCaptacaoErrors(async (c) => c.json(await service.replaceBloqueios(idParam(c), await readJson(c)))),

  preview: withCaptacaoErrors(async (c) => c.json(await service.previewAgenda(idParam(c), c.req.query(), new Date()))),

  getQuestionnaire: withCaptacaoErrors(async (c) => c.json(await service.getQuestionnaire(idParam(c)))),

  saveQuestionnaire: withCaptacaoErrors(async (c) =>
    c.json(await service.saveDraftQuestionnaire(idParam(c), await readJson(c))),
  ),

  publishQuestionnaire: withCaptacaoErrors(async (c) => c.json(await service.publishQuestionnaire(idParam(c), new Date()))),

  listAppointments: withCaptacaoErrors(async (c) => c.json(await service.listAppointments(idParam(c), c.req.query(), actor(c)))),

  listDayAppointments: withCaptacaoErrors(async (c) => c.json(await service.listDayAppointments(c.req.query(), actor(c)))),

  searchDayAppointments: withCaptacaoErrors(async (c) =>
    c.json(await service.searchDayAppointments(await readJson(c), actor(c))),
  ),

  searchByPerson:withCaptacaoErrors(async (c) => c.json(await service.searchByPerson(await readJson(c), actor(c)))),

  getAppointment: withCaptacaoErrors(async (c) => c.json(await service.getAppointment(idParam(c), actor(c)))),

  cancelAppointment: withCaptacaoErrors(async (c) => c.json(await service.cancelAppointmentByAdmin(idParam(c), actor(c)))),

  cancelSameIp: withCaptacaoErrors(async (c) => c.json(await service.cancelSameIpByAdmin(idParam(c), actor(c)))),

  setAttendance: withCaptacaoErrors(async (c) => c.json(await service.setAttendance(idParam(c), await readJson(c), actor(c)))),

  anonymizeAppointment: withCaptacaoErrors(async (c) => c.json(await service.anonymizeAppointment(idParam(c), actor(c)))),

  resendEmail: withCaptacaoErrors(async (c) => c.json(await service.resendEmail(idParam(c), actor(c)))),
};
