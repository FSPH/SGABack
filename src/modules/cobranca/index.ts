/**
 * Módulo Cobrança (Stripe Billing por empresa): o que a composição (app.ts / index.ts) usa. Só src/app.ts e src/index.ts importam este arquivo
 * (ver architecture.test.ts). Só importa a platform. Fatia 1: catálogo de módulos, preços versionados e régua de inadimplência (super-admin);
 * Fatia 2: estado de acesso por empresa (avaliador puro + política por superfície), gate (402), entitlements (módulos contratados) e contas
 * em TRIAL ao criar empresa. Gate e entitlements só são REGISTRADOS com COBRANCA_ENABLED=true (desligado: nada bloqueia). Sem chamada ao Stripe.
 */
import { registerAccessGate } from "../../platform/billing/accessGate.ts";
import { registerEmpresaLifecycle } from "../../platform/billing/empresaLifecycle.ts";
import { registerEntitlementPort } from "../../platform/billing/entitlements.ts";
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { buildCobranca } from "./compose.ts";
import { COBRANCA_PERMISSION_DEFS } from "./domain/permissions.ts";
import { readCobrancaConfig } from "./infra/cobrancaConfig.ts";
import { PrismaUnitOfWork } from "./infra/PrismaUnitOfWork.ts";
import { RegistryPermissionCatalog } from "./infra/RegistryPermissionCatalog.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("cobranca", COBRANCA_PERMISSION_DEFS);

const config = readCobrancaConfig();
const cobranca = buildCobranca({ uow: new PrismaUnitOfWork(), registro: new RegistryPermissionCatalog(), timeZone: config.timezone });

// A conta de cobrança (TRIAL) nasce com a empresa, esteja o gate ligado ou não.
registerEmpresaLifecycle({ onEmpresaCreated: (empresaId) => cobranca.services.contas.aoCriarEmpresa(empresaId) });
if (config.enabled) {
  registerAccessGate(cobranca.gate);
  registerEntitlementPort(cobranca.entitlements);
}

/** Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts (/api/platform/billing ANTES de /api/platform da identidade). */
export const routers = cobranca.routers;

/** Boot: relê e valida a configuração (fuso inválido derruba o processo) e registra se a cobrança está ligada. */
export function bootChecks(): void {
  const config = readCobrancaConfig();
  console.log(`[cobranca] ${config.enabled ? "ligada (gate e entitlements ativos)" : "desligada (sem gate)"} (COBRANCA_ENABLED), fuso ${config.timezone}`);
}
