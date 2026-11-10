import { Hono } from "hono";
import { CaptacaoCampanhaAdminController as ctl } from "../controllers/captacaoCampanhaAdmin.ts";
import { requireNumericId } from "../utils/params.ts";

/**
 * Campanhas da Captação, montadas por routes/captacaoAdmin.ts DEPOIS do guard por nível (requireCaptacaoByLevel) e FORA da
 * allowlist do atendimento: só gestão (o atendimento recebe 403 antes de chegar aqui; o service confere de novo).
 * authMiddleware e bodyLimit já cobrem o router pai.
 */
const campanhas = new Hono();

campanhas.get("/", ctl.list);
campanhas.post("/", ctl.create);
campanhas.get("/:id", requireNumericId, ctl.get);
campanhas.put("/:id", requireNumericId, ctl.update);
campanhas.delete("/:id", requireNumericId, ctl.remove);
campanhas.patch("/:id/status", requireNumericId, ctl.setStatus);
campanhas.post("/:id/agenda", requireNumericId, ctl.generateAgenda);

export default campanhas;
