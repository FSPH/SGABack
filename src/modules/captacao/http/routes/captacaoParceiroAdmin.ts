import { Hono } from "hono";
import { CaptacaoParceiroAdminController as ctl } from "../controllers/captacaoParceiroAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";

/**
 * Parceiros da Captação, montados por routes/captacaoAdmin.ts DEPOIS do guard por nível (requireCaptacaoByLevel) e FORA da
 * allowlist do atendimento: só gestão (o atendimento recebe 403 antes de chegar aqui; o service confere de novo).
 * authMiddleware e bodyLimit já cobrem o router pai.
 */
const parceiros = new Hono();

parceiros.get("/", ctl.list);
parceiros.post("/", ctl.create);
parceiros.put("/:id", requireNumericId, ctl.update);
parceiros.delete("/:id", requireNumericId, ctl.remove);

export default parceiros;
