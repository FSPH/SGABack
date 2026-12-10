import { createHash } from "node:crypto";
import { statusVigente } from "../domain/assinatura.ts";
import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { bannerDe, type Banner } from "../domain/banner.ts";
import { cobrancaError, GatewayError } from "../domain/errors.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import { DIAS_PARA_VENCER_FATURA, type AssinaturaStripe, type MetodoPagamento } from "../domain/stripeModelos.ts";
import type { AvaliacaoService } from "./AvaliacaoService.ts";
import type {
  AssinaturaDetalhe, Clock, ContaRecord, FaturaRecord, ModuloComPreco, PaymentGateway, PreviewStripe, UnitOfWork,
} from "./ports.ts";
import type { SincronizacaoService } from "./SincronizacaoService.ts";

/** O Checkout exige trial_end >= 48 h à frente; com folga. Trial local que acaba antes disso não vai ao Stripe (a cobrança começa no ato). */
const TRIAL_MINIMO_NO_CHECKOUT_MS = 49 * 3_600_000;

export interface EstadoAssinatura {
  readonly exempt: boolean;
  readonly accessState: EstadoAcesso;
  readonly accessStateSince: Date;
  readonly trialEndsAt: Date | null;
  readonly assinatura: AssinaturaDetalhe | null;
  readonly metodo: MetodoPagamento | null;
  /** Soma dos preços contratados por mês (exibição; pró-rata é sempre do Stripe). */
  readonly totalMensalCents: number;
  readonly banner: Banner | null;
  /** Fatura em aberto mais antiga (link para pagar). */
  readonly faturaAberta: FaturaRecord | null;
  readonly integracaoDisponivel: boolean;
}

export interface ModuloOferecido {
  readonly modulo: ModuloComPreco;
  readonly contratado: boolean;
  readonly pendingRemovalAt: Date | null;
  /** Preço do item contratado (versão contratada) ou o preço vigente do catálogo. */
  readonly amountCents: number;
  readonly disponivel: boolean;
}

export interface PreviewAlteracao {
  readonly adicionar: readonly string[];
  readonly removerNoFimDoPeriodo: readonly string[];
  readonly efetivoEm: Date | null;
  readonly preview: PreviewStripe | null;
}

const unico = (codes: readonly string[]) => [...new Set(codes.map((c) => c.trim()).filter(Boolean))];

/**
 * Assinatura da PRÓPRIA empresa (o empresaId vem sempre do token, nunca do corpo/URL). Contratar via Checkout (cartão) ou fatura mensal (boleto/Pix),
 * Portal do cliente, alterar módulos (adição com pró-rata do Stripe agora; remoção só no fim do período) e consulta. Dinheiro e pró-rata: sempre o
 * Stripe. Cartão nunca toca o backend.
 */
export class AssinaturaService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly gateway: PaymentGateway | null,
    private readonly sync: SincronizacaoService,
    private readonly avaliacao: AvaliacaoService,
    private readonly clock: Clock,
    private readonly timeZone: string,
    private readonly publicBaseUrl: string | null,
    private readonly invalidar: (empresaId: number) => void,
  ) {}

  // ── leitura ─────────────────────────────────────────────────────────────────

  async obter(empresaId: number): Promise<EstadoAssinatura> {
    const conta = await this.avaliacao.garantirConta(empresaId);
    const { assinaturas, faturas } = this.uow.repos;
    const assinatura = await assinaturas.atual(conta.id);
    const faturaAberta = (await faturas.abertas(conta.id))[0] ?? null;
    const itens = assinatura && statusVigente(assinatura.status) ? assinatura.itens : [];
    return {
      exempt: conta.exempt, accessState: conta.accessState, accessStateSince: conta.accessStateSince, trialEndsAt: conta.trialEndsAt, assinatura,
      metodo: assinatura?.collectionMethod === "send_invoice" ? "boleto_pix" : assinatura?.collectionMethod === "charge_automatically" ? "cartao" : null,
      totalMensalCents: itens.reduce((soma, i) => soma + i.amountCents * i.quantity, 0),
      banner: bannerDe({
        estado: conta.accessState, trialEndsAt: conta.trialEndsAt, cancelAtPeriodEnd: assinatura?.cancelAtPeriodEnd ?? false,
        currentPeriodEnd: assinatura?.currentPeriodEnd ?? null, now: this.clock.now(), timeZone: this.timeZone,
      }),
      faturaAberta, integracaoDisponivel: this.gateway !== null,
    };
  }

  async faturas(empresaId: number): Promise<FaturaRecord[]> {
    const conta = await this.avaliacao.garantirConta(empresaId);
    return this.uow.repos.faturas.listar(conta.id, 24);
  }

  /** Módulos à venda (ativos e com preço vigente) e o que a empresa já contratou. */
  async modulos(empresaId: number): Promise<ModuloOferecido[]> {
    const conta = await this.avaliacao.garantirConta(empresaId);
    const [catalogo, assinatura] = await Promise.all([this.uow.repos.catalogo.list(), this.uow.repos.assinaturas.atual(conta.id)]);
    const itens = new Map((assinatura && statusVigente(assinatura.status) ? assinatura.itens : []).map((i) => [i.moduloId, i]));
    return catalogo
      .filter((m) => itens.has(m.id) || (m.ativo && m.precoAtual))
      .map((modulo) => {
        const item = itens.get(modulo.id);
        return {
          modulo, contratado: item !== undefined, pendingRemovalAt: item?.pendingRemovalAt ?? null,
          amountCents: item?.amountCents ?? modulo.precoAtual?.amountCents ?? 0,
          disponivel: Boolean(modulo.ativo && modulo.precoAtual?.stripePriceId),
        };
      });
  }

  // ── contratar ───────────────────────────────────────────────────────────────

  /**
   * Cartão: URL do Checkout (mode=subscription). Boleto/Pix: cria a assinatura com fatura mensal (send_invoice, 7 dias) e devolve o link da primeira
   * fatura (null se o trial ainda cobre o período: a fatura chega por e-mail no fim dele).
   */
  async contratar(atorId: number | null, empresaId: number, input: { modulos: readonly string[]; metodo: MetodoPagamento; email?: string | null }): Promise<{ url: string | null }> {
    const gateway = this.exigirGateway();
    const base = this.exigirBase();
    const conta = await this.avaliacao.garantirConta(empresaId);
    if (conta.exempt) throw cobrancaError.invalid("EMPRESA_ISENTA", "Empresa isenta de cobrança");
    const atual = await this.uow.repos.assinaturas.atual(conta.id);
    if (atual && statusVigente(atual.status)) throw cobrancaError.conflict("JA_POSSUI_ASSINATURA", "A empresa já possui assinatura; altere os módulos ou use o portal");
    const escolhidos = await this.resolverModulos(input.modulos);
    const priceIds = escolhidos.map((m) => m.precoAtual!.stripePriceId as string);
    const customerId = await this.garantirCliente(conta, empresaId);
    const trialFuturo = conta.trialEndsAt && conta.trialEndsAt.getTime() > this.clock.now().getTime() ? conta.trialEndsAt : null;
    await this.uow.repos.auditoria.record({
      empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.ASSINATURA_CHECKOUT_INICIADO, motivo: null,
      details: { metodo: input.metodo, modulos: escolhidos.map((m) => m.code) },
    });

    if (input.metodo === "cartao") {
      const trialEnd = trialFuturo && trialFuturo.getTime() - this.clock.now().getTime() >= TRIAL_MINIMO_NO_CHECKOUT_MS ? trialFuturo : null;
      const { url } = await this.stripeCall(() => gateway.criarCheckout({
        customerId, empresaId, priceIds, trialEnd, successUrl: `${base}/admin/assinatura?checkout=sucesso`, cancelUrl: `${base}/admin/assinatura?checkout=cancelado`,
      }));
      return { url };
    }

    const email = input.email?.trim();
    if (!email) throw cobrancaError.validation("Informe o e-mail de cobrança para receber as faturas", "EMAIL_COBRANCA_REQUIRED");
    const dia = this.clock.now().toISOString().slice(0, 10);
    const { assinatura, urlFatura } = await this.stripeCall(async () => {
      await gateway.definirEmailCliente(customerId, email);
      return gateway.criarAssinaturaPorFatura({
        customerId, empresaId, priceIds, trialEnd: trialFuturo, diasParaVencer: DIAS_PARA_VENCER_FATURA,
        chaveIdempotencia: `assinatura-${empresaId}-${hash(priceIds)}-${dia}`,
      });
    });
    await this.gravarAssinatura(conta, assinatura);
    await this.reavaliar(empresaId, "assinatura_criada");
    return { url: urlFatura };
  }

  async portal(empresaId: number): Promise<{ url: string }> {
    const gateway = this.exigirGateway();
    const base = this.exigirBase();
    const conta = await this.avaliacao.garantirConta(empresaId);
    if (conta.exempt) throw cobrancaError.invalid("EMPRESA_ISENTA", "Empresa isenta de cobrança");
    const customerId = await this.garantirCliente(conta, empresaId);
    return this.stripeCall(() => gateway.criarPortal({ customerId, returnUrl: `${base}/admin/assinatura` }));
  }

  // ── alterar módulos ─────────────────────────────────────────────────────────

  /** `preview` = só calcula (Stripe). Senão aplica: adições agora (pró-rata do Stripe), remoções no fim do período (pending_removal_at). */
  async alterarModulos(atorId: number | null, empresaId: number, input: { modulos: readonly string[]; preview: boolean }): Promise<PreviewAlteracao> {
    const gateway = this.exigirGateway();
    const conta = await this.avaliacao.garantirConta(empresaId);
    if (conta.exempt) throw cobrancaError.invalid("EMPRESA_ISENTA", "Empresa isenta de cobrança");
    const assinatura = await this.uow.repos.assinaturas.atual(conta.id);
    if (!assinatura || !statusVigente(assinatura.status) || !assinatura.stripeSubscriptionId || !conta.stripeCustomerId) {
      throw cobrancaError.conflict("SEM_ASSINATURA_VIGENTE", "A empresa não possui assinatura vigente; contrate os módulos primeiro");
    }
    const desejados = await this.resolverModulos(input.modulos);
    const atuais = new Map(assinatura.itens.map((i) => [i.moduloId, i]));
    const novos = desejados.filter((m) => !atuais.has(m.id));
    const saem = assinatura.itens.filter((i) => !desejados.some((m) => m.id === i.moduloId));
    // quem já é contratado mantém a VERSÃO de preço contratada; só o módulo novo entra pelo preço vigente
    const adicionar = novos.map((m) => m.precoAtual!.stripePriceId as string);
    const noFimDoPeriodo = [...assinatura.itens.filter((i) => !saem.includes(i)).map((i) => i.stripePriceId as string), ...adicionar];
    const resumo = { adicionar: novos.map((m) => m.code), removerNoFimDoPeriodo: saem.map((i) => i.moduloCode), efetivoEm: assinatura.currentPeriodEnd };
    if (input.preview) {
      const preview = adicionar.length > 0
        ? await this.stripeCall(() => gateway.preverAlteracao({ customerId: conta.stripeCustomerId!, subscriptionId: assinatura.stripeSubscriptionId!, adicionar }))
        : null;
      return { ...resumo, preview };
    }
    if (adicionar.length === 0 && saem.length === 0 && assinatura.itens.every((i) => i.pendingRemovalAt === null)) return { ...resumo, preview: null };

    const minuto = Math.floor(this.clock.now().getTime() / 60_000);
    const atualizada = await this.stripeCall(() => gateway.alterarItens({
      subscriptionId: assinatura.stripeSubscriptionId!, adicionar, noFimDoPeriodo,
      chaveIdempotencia: `modulos-${assinatura.stripeSubscriptionId}-${hash([...adicionar, "|", ...noFimDoPeriodo])}-${minuto}`,
    }));
    await this.uow.run(async (repos) => {
      await repos.contas.travarEmpresa(empresaId);
      await this.sync.aplicarAssinatura(repos, conta, atualizada, this.clock.now());
      const localId = await repos.assinaturas.idPorStripeId(atualizada.id);
      if (localId !== null) await repos.assinaturas.definirRemocoesPendentes(localId, saem.map((i) => i.moduloId), assinatura.currentPeriodEnd);
      await repos.contas.marcarFatosVerificados(conta.id, this.clock.now());
      await repos.auditoria.record({
        empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.ASSINATURA_MODULOS_ALTERADOS, motivo: null,
        details: { adicionados: resumo.adicionar, removidosNoFimDoPeriodo: resumo.removerNoFimDoPeriodo },
      });
    });
    await this.reavaliar(empresaId, "modulos_alterados");
    return { ...resumo, preview: null };
  }

  // ── internos ────────────────────────────────────────────────────────────────

  private exigirGateway(): PaymentGateway {
    if (!this.gateway) throw cobrancaError.unavailable();
    return this.gateway;
  }

  private exigirBase(): string {
    if (!this.publicBaseUrl) throw cobrancaError.unavailable();
    return this.publicBaseUrl;
  }

  /** GatewayError (rede, recusa do Stripe) => 502 sem vazar a mensagem do provedor. */
  private async stripeCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof GatewayError) {
        console.error(`[cobranca] Stripe recusou/falhou: ${e.code}`);
        throw cobrancaError.upstream();
      }
      throw e;
    }
  }

  /** Módulos pedidos (por code): existem, ativos, com preço vigente já sincronizado no Stripe. O Núcleo nunca é módulo, logo nunca vira item. */
  private async resolverModulos(codes: readonly string[]): Promise<Array<ModuloComPreco>> {
    const pedidos = unico(codes);
    if (pedidos.length === 0) throw cobrancaError.validation("Escolha ao menos um módulo", "MODULOS_REQUIRED");
    const catalogo = await this.uow.repos.catalogo.list();
    return pedidos.map((code) => {
      const m = catalogo.find((x) => x.code === code);
      if (!m || !m.ativo) throw cobrancaError.invalid("MODULO_INDISPONIVEL", `Módulo indisponível: ${code}`);
      if (!m.precoAtual) throw cobrancaError.invalid("MODULO_SEM_PRECO", `Módulo sem preço definido: ${code}`);
      if (!m.precoAtual.stripePriceId) throw cobrancaError.invalid("MODULO_NAO_SINCRONIZADO", `Módulo ainda não disponível para contratação: ${code}`);
      return m;
    });
  }

  /** Customer sob demanda (metadata.empresa_id), gravado em billing_contas.stripe_customer_id; corrida: vale o primeiro gravado. */
  private async garantirCliente(conta: ContaRecord, empresaId: number): Promise<string> {
    if (conta.stripeCustomerId) return conta.stripeCustomerId;
    const gateway = this.exigirGateway();
    const dados = await this.uow.repos.contas.obter(empresaId);
    const id = await this.stripeCall(() => gateway.criarCliente({ empresaId, nome: dados?.empresaNome ?? `Empresa ${empresaId}`, chaveIdempotencia: `cliente-empresa-${empresaId}` }));
    if (await this.uow.repos.contas.definirStripeCustomer(conta.id, id, gateway.livemode)) return id;
    const atual = await this.uow.repos.contas.findByEmpresaId(empresaId);
    return atual?.stripeCustomerId ?? id;
  }

  private async gravarAssinatura(conta: ContaRecord, assinatura: AssinaturaStripe): Promise<void> {
    await this.uow.run(async (repos) => {
      await repos.contas.travarEmpresa(conta.empresaId);
      await this.sync.aplicarAssinatura(repos, conta, assinatura, this.clock.now());
      await repos.contas.marcarFatosVerificados(conta.id, this.clock.now());
    });
  }

  private async reavaliar(empresaId: number, reason: string): Promise<void> {
    this.invalidar(empresaId);
    await this.avaliacao.reavaliar(empresaId, { source: "stripe", reason });
    this.invalidar(empresaId);
  }
}

const hash = (partes: readonly string[]) => createHash("sha256").update(partes.join(",")).digest("hex").slice(0, 12);
