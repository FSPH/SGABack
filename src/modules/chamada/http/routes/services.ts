import { Hono, type Context, type Next } from "hono";
import { ServiceController } from "../controllers/ServiceController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requireReferenceRead } from "../middleware/guards.ts";
import { identifyServicesQuery, isTotemServicesQuery, tenantFromResources } from "../middleware/publicTenant.ts";

const services = new Hono();

const byResource = tenantFromResources(identifyServicesQuery);
const readServices = requireReferenceRead(P.CADASTROS_SERVICOS_LER);

/**
 * Lista de serviços. Com ?totem_id= ou ?unit_id= (tela pública do totem) a empresa vem do recurso; sem eles exige login e a
 * empresa vem do usuário (telas de operação/fluxos).
 */
services.get("/", async (c: Context, next: Next) => {
  if (isTotemServicesQuery(c)) return byResource(c, next);
  // authMiddleware ignora o retorno do next(): uma negação do guard precisa ser gravada em c.res.
  return authMiddleware(c, async () => {
    const denied = await readServices(c, next);
    // next() resolve com o Context (truthy): só uma Response é negação do guard.
    if (denied instanceof Response) c.res = denied;
  });
}, ServiceController.listAll);

export default services;
