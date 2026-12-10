import { Hono } from "hono";
import { CaptacaoParceiroAdminController as ctl } from "../controllers/captacaoParceiroAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { PERM as P, requirePermission as perm } from "../middleware/guards.ts";

/**
 * Parceiros da Captação, montados por routes/captacaoAdmin.ts: TODAS as rotas exigem `captacao.parceiros.gerir` (o atendimento recebe 403;
 * o service confere de novo o nível). authMiddleware e bodyLimit já cobrem o router pai.
 */
const parceiros = new Hono();
parceiros.use(perm(P.PARCEIROS_GERIR));

parceiros.get("/", ctl.list);
parceiros.post("/", ctl.create);
parceiros.put("/:id", requireNumericId, ctl.update);
parceiros.delete("/:id", requireNumericId, ctl.remove);

export default parceiros;
