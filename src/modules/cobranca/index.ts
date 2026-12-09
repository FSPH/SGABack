/**
 * Módulo Cobrança (Stripe Billing por empresa): o que a composição (app.ts / index.ts) usa. Só src/app.ts e src/index.ts importam este arquivo
 * (ver architecture.test.ts). Só importa a platform. Fatia 1: catálogo de módulos, preços versionados e régua de inadimplência (super-admin);
 * NADA bloqueia o acesso de ninguém (sem gate) e não há chamada ao Stripe. COBRANCA_ENABLED=false por padrão.
 */
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { buildCobranca } from "./compose.ts";
import { COBRANCA_PERMISSION_DEFS } from "./domain/permissions.ts";
import { readCobrancaConfig } from "./infra/cobrancaConfig.ts";
import { PrismaUnitOfWork } from "./infra/PrismaUnitOfWork.ts";
import { RegistryPermissionCatalog } from "./infra/RegistryPermissionCatalog.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("cobranca", COBRANCA_PERMISSION_DEFS);

const cobranca = buildCobranca({ uow: new PrismaUnitOfWork(), registro: new RegistryPermissionCatalog() });

/** Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts (/api/platform/billing ANTES de /api/platform da identidade). */
export const routers = cobranca.routers;

/** Boot: lê e valida a configuração (fuso inválido derruba o processo) e registra se a cobrança está ligada. */
export function bootChecks(): void {
  const config = readCobrancaConfig();
  console.log(`[cobranca] ${config.enabled ? "ligada" : "desligada"} (COBRANCA_ENABLED), fuso ${config.timezone}; sem gate de acesso nesta fatia`);
}
