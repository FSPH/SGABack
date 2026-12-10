import { Hono } from "hono";
import { CaptacaoCampanhaAdminController as ctl } from "../controllers/captacaoCampanhaAdmin.ts";
import { requireNumericId, requireNumericParam } from "../../../../platform/http/params.ts";
import { PERM as P, requirePermission as perm } from "../middleware/guards.ts";

/**
 * Campanhas da Captação, montadas por routes/captacaoAdmin.ts: TODAS as rotas exigem `captacao.campanhas.gerir` (o atendimento recebe 403;
 * o service confere de novo o nível). authMiddleware e bodyLimit já cobrem o router pai.
 */
const campanhas = new Hono();
campanhas.use(perm(P.CAMPANHAS_GERIR));

campanhas.get("/", ctl.list);
campanhas.post("/", ctl.create);
campanhas.get("/:id", requireNumericId, ctl.get);
campanhas.put("/:id", requireNumericId, ctl.update);
campanhas.delete("/:id", requireNumericId, ctl.remove);
campanhas.patch("/:id/status", requireNumericId, ctl.setStatus);
campanhas.get("/:id/convite", requireNumericId, ctl.getInvite);
campanhas.post("/:id/convite/novo", requireNumericId, ctl.rotateInvite);
campanhas.post("/:id/convite/enviar-email", requireNumericId, ctl.sendInviteEmail);
campanhas.post("/:id/agenda", requireNumericId, ctl.generateAgenda);
campanhas.put("/:id/agendas/:agendaId", requireNumericId, requireNumericParam("agendaId"), ctl.linkAgenda);
campanhas.delete("/:id/agendas/:agendaId", requireNumericId, requireNumericParam("agendaId"), ctl.unlinkAgenda);

export default campanhas;
