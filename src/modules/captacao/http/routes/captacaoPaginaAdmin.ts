import { Hono } from "hono";
import { CaptacaoPaginaAdminController as ctl } from "../controllers/captacaoPaginaAdmin.ts";
import { PERM as P, requirePermission as perm } from "../middleware/guards.ts";

/** Página de agendamento, montada por routes/captacaoAdmin.ts: exige `captacao.pagina.gerir` (o service confere de novo o nível). */
const pagina = new Hono();
pagina.use(perm(P.PAGINA_GERIR));

pagina.get("/", ctl.get);
pagina.put("/", ctl.update);

export default pagina;
