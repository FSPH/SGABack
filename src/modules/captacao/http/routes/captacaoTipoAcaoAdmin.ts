import { Hono } from "hono";
import { CaptacaoTipoAcaoAdminController as ctl } from "../controllers/captacaoTipoAcaoAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { PERM as P, requirePermission as perm } from "../middleware/guards.ts";

/**
 * Tipos de ação da Captação, montados por routes/captacaoAdmin.ts: TODAS as rotas exigem `captacao.tiposacao.gerir` (o atendimento recebe 403;
 * o service confere de novo o nível). authMiddleware e bodyLimit já cobrem o router pai.
 */
const tiposAcao = new Hono();
tiposAcao.use(perm(P.TIPOSACAO_GERIR));

tiposAcao.get("/", ctl.list);
tiposAcao.post("/", ctl.create);
tiposAcao.patch("/:id", requireNumericId, ctl.update);
tiposAcao.delete("/:id", requireNumericId, ctl.remove);

export default tiposAcao;
