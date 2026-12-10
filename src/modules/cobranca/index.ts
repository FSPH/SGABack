/**
 * Módulo Cobrança (Stripe Billing por empresa): o que a composição (app.ts / index.ts) usa. Só src/app.ts e src/index.ts importam este arquivo
 * (ver architecture.test.ts). Só importa a platform. Fatia 1: catálogo de módulos, preços versionados e régua de inadimplência (super-admin);
 * Fatia 2: estado de acesso por empresa (avaliador puro + política por superfície), gate (402), entitlements (módulos contratados) e contas
 * em TRIAL ao criar empresa. Gate e entitlements só são REGISTRADOS com COBRANCA_ENABLED=true (desligado: nada bloqueia).
 * Fatia 3: integração Stripe (StripeGateway), rotas da empresa /api/admin/assinatura, webhook /api/webhooks/stripe e reconciliação.
 */
import { registerAccessGate } from "../../platform/billing/accessGate.ts";
import { registerEmpresaLifecycle } from "../../platform/billing/empresaLifecycle.ts";
import { registerEntitlementPort } from "../../platform/billing/entitlements.ts";
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { buildCobranca } from "./compose.ts";
import { COBRANCA_PERMISSION_DEFS } from "./domain/permissions.ts";
import { assertCobrancaConfig, readCobrancaConfig } from "./infra/cobrancaConfig.ts";
import { PrismaUnitOfWork } from "./infra/PrismaUnitOfWork.ts";
import { RegistryPermissionCatalog } from "./infra/RegistryPermissionCatalog.ts";
import { StripeGateway } from "./infra/StripeGateway.ts";
import { startJobs as startCobrancaJobs, type JobHandle } from "./infra/jobs/cobrancaJobs.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("cobranca", COBRANCA_PERMISSION_DEFS);

const config = readCobrancaConfig();
/** Integração Stripe só com a cobrança ligada E as chaves presentes (o boot aborta se ligada sem chaves: ver bootChecks). */
const gateway = config.enabled && config.stripeSecretKey && config.stripeWebhookSecret
  ? new StripeGateway({ secretKey: config.stripeSecretKey, webhookSecret: config.stripeWebhookSecret, livemode: config.livemode === true })
  : null;
const cobranca = buildCobranca({ uow: new PrismaUnitOfWork(), registro: new RegistryPermissionCatalog(), timeZone: config.timezone, gateway, publicBaseUrl: config.publicBaseUrl });

// A conta de cobrança (TRIAL) nasce com a empresa, esteja o gate ligado ou não.
registerEmpresaLifecycle({ onEmpresaCreated: (empresaId) => cobranca.services.contas.aoCriarEmpresa(empresaId) });
if (config.enabled) {
  registerAccessGate(cobranca.gate);
  registerEntitlementPort(cobranca.entitlements);
}

/** Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts (/api/platform/billing ANTES de /api/platform da identidade). */
export const routers = cobranca.routers;

export type { JobHandle };

/**
 * Inicia os jobs da cobrança (avaliação diária, reconciliação periódica, limpeza de eventos LGPD).
 * Só deve ser chamado se COBRANCA_ENABLED=true (src/index.ts verifica antes de chamar).
 */
export function startJobs(): JobHandle[] {
  return startCobrancaJobs({ avaliacao: cobranca.avaliacao, reconciliacao: cobranca.reconciliacao });
}

/**
 * Boot: relê e valida a configuração e registra se a cobrança está ligada. Aborta o processo (lança) com: fuso inválido, chave sk_live_ fora de
 * NODE_ENV=production, formato inválido das variáveis STRIPE_ ou de BILLING_PUBLIC_BASE_URL ou COBRANCA_ENABLED=true sem as chaves. Nunca loga segredos.
 */
export function bootChecks(): void {
  const config = assertCobrancaConfig();
  const stripe = config.stripeSecretKey ? `Stripe ${config.livemode ? "LIVE" : "teste"}` : "Stripe não configurado";
  console.log(`[cobranca] ${config.enabled ? "ligada (gate e entitlements ativos)" : "desligada (sem gate)"} (COBRANCA_ENABLED), ${stripe}, fuso ${config.timezone}`);
}
