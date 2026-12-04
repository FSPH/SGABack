import { Hono } from "hono";
import { CaptacaoPaginaAdminController as ctl } from "../controllers/captacaoPaginaAdmin.ts";

/** Página de agendamento, montada por routes/captacaoAdmin.ts depois do guard por nível (só gestão; o service confere de novo). */
const pagina = new Hono();

pagina.get("/", ctl.get);
pagina.put("/", ctl.update);

export default pagina;
