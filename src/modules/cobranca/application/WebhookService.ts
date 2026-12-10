import { cobrancaError, GatewayError } from "../domain/errors.ts";
import { clienteDoEvento, empresaMetaDoEvento, eventoDeJson, type AssinaturaStripe, type EventoStripe } from "../domain/stripeModelos.ts";
import type { AvaliacaoService } from "./AvaliacaoService.ts";
import type { Clock, ContaRecord, PaymentGateway, UnitOfWork } from "./ports.ts";
import type { SincronizacaoService } from "./SincronizacaoService.ts";

export type ResultadoWebhook = "processado" | "duplicado" | "ignorado";

type Manipulador = (evento: EventoStripe, conta: ContaRecord) => Promise<void>;

/** Divergência entre a empresa do cliente (billing_contas) e o metadata.empresa_id do objeto: nunca se aplica (possível vazamento entre tenants). */
class DivergenciaDeEmpresaError extends Error {
  constructor() {
    super("metadata.empresa_id diverge da empresa do cliente");
    this.name = "DivergenciaDeEmpresaError";
  }
}

/** Eventos do Stripe que o SGA trata (o que se assina no Dashboard/CLI; ver docs/cobranca.md). */
export const EVENTOS_DE_ASSINATURA = ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "customer.subscription.trial_will_end"] as const;
export const EVENTOS_DE_FATURA = ["invoice.finalized", "invoice.paid", "invoice.payment_failed", "invoice.payment_action_required", "invoice.voided", "invoice.marked_uncollectible"] as const;
export const EVENTO_DE_CHECKOUT = "checkout.session.completed";

const MAX_ERRO = 120;

/** Texto seguro para last_error: só nome do erro e código (nunca mensagem do Stripe/driver, que pode ter dados). */
function erroSeguro(e: unknown): string {
  if (e instanceof GatewayError) return `gateway:${e.code}`;
  const err = (e ?? {}) as { name?: unknown; code?: unknown };
  const nome = typeof err.name === "string" ? err.name : "Error";
  const code = typeof err.code === "string" && /^[A-Z0-9_]{1,32}$/.test(err.code) ? `:${err.code}` : "";
  return `${nome}${code}`.slice(0, MAX_ERRO);
}

/**
 * Webhook do Stripe (idempotente e tolerante a desordem). Ordem: (1) assinatura HMAC verificada ANTES de qualquer I/O; (2) descarta livemode divergente;
 * (3) INSERT em billing_stripe_events (UNIQUE): duplicado PROCESSED/IGNORED => nada a fazer, RECEIVED/FAILED => reprocessa; (4) handler por tipo (Strategy);
 * (5) reavalia a empresa com facts_verified_at = agora (pagar melhora o estado na hora) e invalida os caches do gate. Falha => FAILED + exceção (o
 * Stripe reentrega). Como a ordem de chegada não é confiável, cada handler busca o objeto MAIS RECENTE no Stripe (fallback: o payload) e grava sob a
 * guarda monotônica de `stripe_updated_at`.
 */
export class WebhookService {
  private readonly manipuladores = new Map<string, Manipulador>();

  constructor(
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGateway | null,
    private readonly sync: SincronizacaoService,
    private readonly avaliacao: AvaliacaoService,
    private readonly clock: Clock,
    /** Descarta os caches do gate/entitlements da empresa. */
    private readonly invalidar: (empresaId: number) => void,
  ) {
    const assinatura: Manipulador = (e, conta) => this.sincronizarAssinatura(e, conta);
    const fatura: Manipulador = (e, conta) => this.sincronizarFatura(e, conta);
    for (const tipo of EVENTOS_DE_ASSINATURA) this.manipuladores.set(tipo, assinatura);
    for (const tipo of EVENTOS_DE_FATURA) this.manipuladores.set(tipo, fatura);
    this.manipuladores.set(EVENTO_DE_CHECKOUT, (e, conta) => this.sincronizarCheckout(e, conta));
  }

  /** Entrada do HTTP. Assinatura inválida => WebhookAssinaturaInvalidaError (400, nenhuma escrita). Falha ao processar => relança (500). */
  async receber(corpoBruto: string, assinatura: string | undefined): Promise<ResultadoWebhook> {
    if (!this.gateway) throw cobrancaError.unavailable();
    const evento = this.gateway.verificarEvento(corpoBruto, assinatura);
    if (evento.livemode !== this.gateway.livemode) {
      await this.uow.repos.eventos.registrar(evento, "IGNORED", "livemode_divergente");
      return "ignorado";
    }
    return this.processar(evento);
  }

  /** Reprocessa um evento já gravado (FAILED), vindo do payload minimizado. */
  async reprocessar(payload: unknown): Promise<ResultadoWebhook> {
    const evento = eventoDeJson(payload);
    if (!evento) return "ignorado";
    return this.processar(evento);
  }

  private async processar(evento: EventoStripe): Promise<ResultadoWebhook> {
    const { eventos } = this.uow.repos;
    const registro = await eventos.registrar(evento, "RECEIVED");
    if (!registro.criado && (registro.status === "PROCESSED" || registro.status === "IGNORED")) return "duplicado";
    await eventos.iniciarTentativa(evento.id);
    try {
      const resultado = await this.executar(evento);
      await eventos.marcar(evento.id, resultado === "ignorado" ? "IGNORED" : "PROCESSED", null, this.clock.now());
      return resultado;
    } catch (e) {
      console.error(`[cobranca] webhook ${evento.type} ${evento.id} falhou: ${erroSeguro(e)}`);
      await eventos.marcar(evento.id, "FAILED", erroSeguro(e), this.clock.now()).catch((e2) => console.error(`[cobranca] não foi possível marcar o evento ${evento.id} como FAILED: ${erroSeguro(e2)}`));
      throw e;
    }
  }

  private async executar(evento: EventoStripe): Promise<"processado" | "ignorado"> {
    const manipulador = this.manipuladores.get(evento.type);
    if (!manipulador) return "ignorado";
    const clienteId = clienteDoEvento(evento);
    const meta = empresaMetaDoEvento(evento);
    const conta = clienteId ? await this.uow.repos.contas.findByStripeCustomerId(clienteId) : null;
    if (!conta) {
      if (meta !== null) throw new Error("cliente desconhecido com metadata.empresa_id");
      console.warn(`[cobranca] webhook ${evento.type} ${evento.id}: cliente desconhecido (ignorado)`);
      return "ignorado";
    }
    if (meta !== null && meta !== conta.empresaId) {
      console.error(`[cobranca] webhook ${evento.type} ${evento.id}: metadata.empresa_id=${meta} diverge da empresa ${conta.empresaId} do cliente`);
      throw new DivergenciaDeEmpresaError();
    }
    this.invalidar(conta.empresaId);
    await manipulador(evento, conta);
    await this.avaliacao.reavaliar(conta.empresaId, { source: "stripe", reason: `stripe:${evento.type}` });
    this.invalidar(conta.empresaId);
    return "processado";
  }

  // ── handlers ──────────────────────────────────────────────────────────────────

  private async sincronizarAssinatura(evento: EventoStripe, conta: ContaRecord): Promise<void> {
    if (evento.kind !== "assinatura") throw new Error("evento sem assinatura");
    await this.gravarAssinatura(conta, evento.objeto.id, evento.objeto, evento);
  }

  private async sincronizarCheckout(evento: EventoStripe, conta: ContaRecord): Promise<void> {
    if (evento.kind !== "checkout") throw new Error("evento sem sessão de checkout");
    if (evento.objeto.subscriptionId) await this.gravarAssinatura(conta, evento.objeto.subscriptionId, null, evento);
    else await this.verificado(conta);
  }

  private async sincronizarFatura(evento: EventoStripe, conta: ContaRecord): Promise<void> {
    if (evento.kind !== "fatura") throw new Error("evento sem fatura");
    const payload = evento.objeto;
    // assinatura ANTES da fatura (a fatura se liga à assinatura local) e porque pagar muda o status da assinatura já
    if (payload.subscriptionId) await this.gravarAssinatura(conta, payload.subscriptionId, null, evento);
    const lido = await this.maisRecente(() => this.gateway!.obterFatura(payload.id), payload, evento);
    if (!lido) return this.verificado(conta);
    await this.uow.run(async (repos) => {
      await repos.contas.travarEmpresa(conta.empresaId);
      await this.sync.aplicarFatura(repos, conta, lido.snap, lido.at);
      await repos.contas.marcarFatosVerificados(conta.id, this.clock.now());
    });
  }

  /**
   * Busca o objeto mais recente no Stripe (hora da busca = `at`); se o Stripe não responde (ou o objeto não existe mais), cai no payload do evento
   * com `at` = hora de criação do evento. Em qualquer caso a guarda monotônica impede regressão. null = nada a gravar.
   */
  private async maisRecente<T>(buscar: () => Promise<T | null>, payload: T | null, evento: EventoStripe): Promise<{ snap: T; at: Date } | null> {
    const buscadoEm = this.clock.now();
    try {
      const atual = await buscar();
      if (atual) return { snap: atual, at: buscadoEm };
    } catch (e) {
      if (!(e instanceof GatewayError) || !payload) throw e;
      console.warn(`[cobranca] webhook ${evento.id}: Stripe indisponível (${e.code}); usando o payload do evento`);
    }
    return payload ? { snap: payload, at: evento.created } : null;
  }

  private async gravarAssinatura(conta: ContaRecord, assinaturaId: string, payload: AssinaturaStripe | null, evento: EventoStripe): Promise<void> {
    const lido = await this.maisRecente(() => this.gateway!.obterAssinatura(assinaturaId), payload, evento);
    if (!lido) return this.verificado(conta);
    await this.uow.run(async (repos) => {
      await repos.contas.travarEmpresa(conta.empresaId);
      await this.sync.aplicarAssinatura(repos, conta, lido.snap, lido.at);
      await repos.contas.marcarFatosVerificados(conta.id, this.clock.now());
    });
  }

  private async verificado(conta: ContaRecord): Promise<void> {
    await this.uow.repos.contas.marcarFatosVerificados(conta.id, this.clock.now());
  }
}
