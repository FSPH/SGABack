/**
 * Composição da cobrança (Factory): liga as portas às implementações recebidas e devolve serviços, routers, o gate de acesso e os entitlements.
 * index.ts injeta a infraestrutura real (Prisma); os testes injetam fakes. Sem efeito colateral na importação.
 */
import { TtlCache } from "../../platform/cache/TtlCache.ts";
import type { Entitlements } from "../../platform/billing/entitlements.ts";
import { AssinaturaService } from "./application/AssinaturaService.ts";
import { AccessGateService } from "./application/AccessGateService.ts";
import { AvaliacaoService } from "./application/AvaliacaoService.ts";
import { CatalogoService } from "./application/CatalogoService.ts";
import { ContaService } from "./application/ContaService.ts";
import { EntitlementService } from "./application/EntitlementService.ts";
import { ReconciliacaoService } from "./application/ReconciliacaoService.ts";
import { ReguaService } from "./application/ReguaService.ts";
import { SincronizacaoService } from "./application/SincronizacaoService.ts";
import { WebhookService } from "./application/WebhookService.ts";
import type { Clock, PaymentGateway, PermissionRegistryPort, UnitOfWork } from "./application/ports.ts";
import type { CobrancaServices } from "./application/services.ts";
import type { EstadoAcesso } from "./domain/estadoAcesso.ts";
import { createAssinaturaRouter } from "./http/routes/assinaturaRoutes.ts";
import { createPlatformBillingRouter } from "./http/routes/platformBillingRoutes.ts";
import { createStripeWebhookRouter } from "./http/routes/stripeWebhookRoute.ts";

/** TTL curto: o gate roda em toda requisição; mudanças feitas neste processo invalidam na hora, entre réplicas o TTL limita a defasagem. */
export const GATE_CACHE_TTL_MS = 30_000;

export interface CobrancaDeps {
  readonly uow: UnitOfWork;
  readonly registro: PermissionRegistryPort;
  readonly clock?: Clock;
  readonly timeZone?: string;
  /** Provedor de pagamento; null = integração indisponível (cobrança desligada ou sem chaves): checkout/portal/webhook respondem 503 e o catálogo fica pendente. */
  readonly gateway?: PaymentGateway | null;
  /** Origem pública do front (success/cancel/return do Checkout e do Portal). */
  readonly publicBaseUrl?: string | null;
}

export function buildCobranca(deps: CobrancaDeps) {
  const clock = deps.clock ?? { now: () => new Date() };
  const now = () => clock.now().getTime();
  const timeZone = deps.timeZone ?? "America/Sao_Paulo";
  const gateway = deps.gateway ?? null;
  const avaliacao = new AvaliacaoService(deps.uow, clock, timeZone);
  const gate = new AccessGateService(deps.uow, avaliacao, clock, new TtlCache<EstadoAcesso>(GATE_CACHE_TTL_MS, now));
  const entitlements = new EntitlementService(deps.uow, deps.registro, new TtlCache<Entitlements>(GATE_CACHE_TTL_MS, now));
  const invalidar = (empresaId: number) => {
    gate.invalidar(empresaId);
    entitlements.invalidar(empresaId);
  };
  const contas = new ContaService(deps.uow, avaliacao, clock, invalidar);
  const sync = new SincronizacaoService();
  const webhook = new WebhookService(deps.uow, gateway, sync, avaliacao, clock, invalidar);
  const services: CobrancaServices = {
    catalogo: new CatalogoService(deps.uow, deps.registro, gateway),
    regua: new ReguaService(deps.uow, async (atorId, empresaId) => {
      invalidar(empresaId);
      await avaliacao.reavaliar(empresaId, { source: "super_admin", actorUserId: atorId, reason: "regua_alterada" });
      invalidar(empresaId);
    }),
    contas,
    assinatura: new AssinaturaService(deps.uow, gateway, sync, avaliacao, clock, timeZone, deps.publicBaseUrl ?? null, invalidar),
    webhook,
    reconciliacao: new ReconciliacaoService(deps.uow, gateway, sync, avaliacao, webhook, clock, invalidar),
  };
  return {
    services, gate, entitlements, avaliacao,
    reconciliacao: services.reconciliacao,
    routers: { platform: createPlatformBillingRouter(services), assinatura: createAssinaturaRouter(services), webhookStripe: createStripeWebhookRouter(services.webhook) },
  };
}
