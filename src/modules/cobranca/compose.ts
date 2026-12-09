/**
 * Composição da cobrança (Factory): liga as portas às implementações recebidas e devolve serviços e routers.
 * index.ts injeta a infraestrutura real (Prisma); os testes injetam fakes. Sem efeito colateral na importação.
 */
import { CatalogoService } from "./application/CatalogoService.ts";
import { ReguaService } from "./application/ReguaService.ts";
import type { PermissionRegistryPort, UnitOfWork } from "./application/ports.ts";
import type { CobrancaServices } from "./application/services.ts";
import { createPlatformBillingRouter } from "./http/routes/platformBillingRoutes.ts";

export interface CobrancaDeps {
  readonly uow: UnitOfWork;
  readonly registro: PermissionRegistryPort;
}

export function buildCobranca(deps: CobrancaDeps) {
  const services: CobrancaServices = {
    catalogo: new CatalogoService(deps.uow, deps.registro),
    regua: new ReguaService(deps.uow),
  };
  return { services, routers: { platform: createPlatformBillingRouter(services) } };
}
