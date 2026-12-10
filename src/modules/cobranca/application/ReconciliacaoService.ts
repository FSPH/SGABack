import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { cobrancaError, GatewayError } from "../domain/errors.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import { clienteDoEvento, eventoDeJson, type AssinaturaStripe, type FaturaStripe } from "../domain/stripeModelos.ts";
import type { AvaliacaoService } from "./AvaliacaoService.ts";
import type { Clock, PaymentGateway, UnitOfWork } from "./ports.ts";
import type { SincronizacaoService } from "./SincronizacaoService.ts";
import type { WebhookService } from "./WebhookService.ts";

export interface Divergencia {
  readonly tipo: "assinatura" | "fatura";
  /** Id do objeto no Stripe. */
  readonly id: string;
  readonly campo: string;
  readonly local: string | number | null;
  readonly stripe: string | number | null;
}

export interface ResultadoReconciliacao {
  readonly semClienteStripe: boolean;
  readonly divergencias: readonly Divergencia[];
  readonly eventosReprocessados: number;
  readonly eventosComFalha: number;
  readonly estadoAnterior: EstadoAcesso;
  readonly estado: EstadoAcesso;
}

const LIMITE_FATURAS = 24;
const LIMITE_EVENTOS_FALHOS = 50;

const precosOrdenados = (ids: readonly (string | null)[]) => ids.filter(Boolean).sort().join(",");

/**
 * Reconciliação de UMA empresa (acionada pelo super-admin; o agendamento por job é da fatia 6): compara assinatura e faturas locais com o Stripe,
 * corrige a deriva (grava o que o Stripe diz), reprocessa eventos FAILED do cliente, renova `facts_verified_at`, reavalia o estado e registra as
 * divergências em billing_state_history.
 */
export class ReconciliacaoService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGateway | null,
    private readonly sync: SincronizacaoService,
    private readonly avaliacao: AvaliacaoService,
    private readonly webhook: WebhookService,
    private readonly clock: Clock,
    private readonly invalidar: (empresaId: number) => void,
  ) {}

  async reconciliar(atorId: number | null, empresaId: number): Promise<ResultadoReconciliacao> {
    if (!this.gateway) throw cobrancaError.unavailable();
    const conta = await this.uow.repos.contas.findByEmpresaId(empresaId);
    if (!conta) throw cobrancaError.notFound("Empresa sem conta de cobrança");
    if (!conta.stripeCustomerId) {
      return { semClienteStripe: true, divergencias: [], eventosReprocessados: 0, eventosComFalha: 0, estadoAnterior: conta.accessState, estado: conta.accessState };
    }
    const customerId = conta.stripeCustomerId;
    const buscadoEm = this.clock.now();
    let remotas: AssinaturaStripe[];
    let faturas: FaturaStripe[];
    try {
      [remotas, faturas] = await Promise.all([this.gateway.listarAssinaturas(customerId), this.faturasParaConferir(this.gateway, customerId, conta.id)]);
    } catch (e) {
      if (e instanceof GatewayError) throw cobrancaError.upstream();
      throw e;
    }
    const divergencias = [...(await this.divergenciasDeAssinaturas(remotas)), ...(await this.divergenciasDeFaturas(faturas))];

    await this.uow.run(async (repos) => {
      await repos.contas.travarEmpresa(empresaId);
      for (const a of remotas) await this.sync.aplicarAssinatura(repos, conta, a, buscadoEm);
      for (const f of faturas) await this.sync.aplicarFatura(repos, conta, f, buscadoEm);
      await repos.contas.marcarFatosVerificados(conta.id, this.clock.now());
      if (divergencias.length > 0) {
        await repos.historico.record({
          contaId: conta.id, de: conta.accessState, para: conta.accessState, reason: "reconciliacao_divergencia", source: atorId === null ? "sistema" : "super_admin",
          actorUserId: atorId, details: { divergencias: divergencias.slice(0, 50) },
        });
      }
    });

    const { reprocessados, falhas } = await this.reprocessarFalhos(customerId);
    this.invalidar(empresaId);
    const r = await this.avaliacao.reavaliar(empresaId, { source: atorId === null ? "sistema" : "super_admin", actorUserId: atorId, reason: "reconciliacao" });
    this.invalidar(empresaId);
    await this.uow.repos.auditoria.record({
      empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.CONTA_RECONCILIADA, motivo: null,
      details: { divergencias: divergencias.length, eventosReprocessados: reprocessados, eventosComFalha: falhas },
    });
    return { semClienteStripe: false, divergencias, eventosReprocessados: reprocessados, eventosComFalha: falhas, estadoAnterior: conta.accessState, estado: r.conta.accessState };
  }

  /** As últimas faturas do Stripe + cada fatura local ainda em aberto que não veio na listagem (pode ter sido paga/anulada fora do nosso radar). */
  private async faturasParaConferir(gateway: PaymentGateway, customerId: string, contaId: number): Promise<FaturaStripe[]> {
    const recentes = await gateway.listarFaturas(customerId, LIMITE_FATURAS);
    const vistas = new Set(recentes.map((f) => f.id));
    const extras: FaturaStripe[] = [];
    for (const aberta of await this.uow.repos.faturas.abertas(contaId)) {
      if (vistas.has(aberta.stripeInvoiceId)) continue;
      const f = await gateway.obterFatura(aberta.stripeInvoiceId);
      if (f) extras.push(f);
    }
    return [...recentes, ...extras];
  }

  private async divergenciasDeAssinaturas(remotas: readonly AssinaturaStripe[]): Promise<Divergencia[]> {
    const out: Divergencia[] = [];
    for (const r of remotas) {
      const local = await this.uow.repos.assinaturas.porStripeId(r.id);
      const d = (campo: string, l: string | number | null, s: string | number | null) => { if (l !== s) out.push({ tipo: "assinatura", id: r.id, campo, local: l, stripe: s }); };
      d("status", local?.status ?? null, r.status);
      d("collection_method", local?.collectionMethod ?? null, r.collectionMethod);
      d("itens", local ? precosOrdenados(local.itens.map((i) => i.stripePriceId)) : null, precosOrdenados(r.itens.map((i) => i.priceId)));
    }
    return out;
  }

  private async divergenciasDeFaturas(remotas: readonly FaturaStripe[]): Promise<Divergencia[]> {
    const out: Divergencia[] = [];
    for (const r of remotas) {
      const local = await this.uow.repos.faturas.porStripeId(r.id);
      const d = (campo: string, l: string | number | null, s: string | number | null) => { if (l !== s) out.push({ tipo: "fatura", id: r.id, campo, local: l, stripe: s }); };
      d("status", local?.status ?? null, r.status);
      d("amount_due", local?.amountDueCents ?? null, r.amountDueCents);
      d("amount_paid", local?.amountPaidCents ?? null, r.amountPaidCents);
    }
    return out;
  }

  /** Eventos FAILED do cliente (o Stripe pode já ter desistido de reentregar). Falha ao reprocessar não derruba a reconciliação. */
  private async reprocessarFalhos(customerId: string): Promise<{ reprocessados: number; falhas: number }> {
    let reprocessados = 0;
    let falhas = 0;
    for (const f of await this.uow.repos.eventos.listarFalhos(LIMITE_EVENTOS_FALHOS)) {
      const evento = eventoDeJson(f.payload);
      if (!evento || clienteDoEvento(evento) !== customerId) continue;
      try {
        await this.webhook.reprocessar(f.payload);
        reprocessados++;
      } catch {
        falhas++;
      }
    }
    return { reprocessados, falhas };
  }
}
