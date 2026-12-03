import { Hono } from "hono";
import { CaptacaoTipoAcaoAdminController as ctl } from "../controllers/captacaoTipoAcaoAdmin.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";

/**
 * Tipos de ação da Captação, montados por routes/captacaoAdmin.ts DEPOIS do guard por nível (requireCaptacaoByLevel) e FORA da
 * allowlist do atendimento: só gestão (o atendimento recebe 403 antes de chegar aqui; o service confere de novo).
 * authMiddleware e bodyLimit já cobrem o router pai.
 */
const tiposAcao = new Hono();

tiposAcao.get("/", ctl.list);
tiposAcao.post("/", ctl.create);
tiposAcao.patch("/:id", requireNumericId, ctl.update);
tiposAcao.delete("/:id", requireNumericId, ctl.remove);

export default tiposAcao;
