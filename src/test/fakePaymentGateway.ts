/**
 * Provedor de pagamento falso, em memória: nenhuma rede, nenhum SDK. Guarda as chamadas (`calls`) e o "estado do Stripe" (assinaturas/faturas) para os testes
 * de serviço e de rota da cobrança. Falhas injetáveis por operação (`falhar`). Só testes importam.
 */
import type {
  AlterarItensInput, AssinaturaPorFaturaInput, CheckoutInput, ClienteInput, PaymentGateway, PreviewStripe,
} from "../modules/cobranca/application/ports.ts";
import { GatewayError, WebhookAssinaturaInvalidaError } from "../modules/cobranca/domain/errors.ts";
import { eventoDeJson, type AssinaturaStripe, type EventoStripe, type FaturaStripe } from "../modules/cobranca/domain/stripeModelos.ts";

export interface Chamada {
  readonly op: string;
  readonly args: unknown;
}

export class FakePaymentGateway implements PaymentGateway {
  livemode = false;
  calls: Chamada[] = [];
  assinaturas = new Map<string, AssinaturaStripe>();
  faturas = new Map<string, FaturaStripe>();
  /** Operações que devem falhar (consumidas a cada chamada se `uma = true`). */
  private falhas = new Map<string, { erro: GatewayError; uma: boolean }>();
  preview: PreviewStripe = { currency: "brl", totalCents: 1234, amountDueCents: 1234, dataCobranca: null, linhas: [{ descricao: "Pró-rata", amountCents: 1234, proration: true }] };
  urlCheckout = "https://checkout.stripe.test/c/sess_1";
  urlPortal = "https://billing.stripe.test/p/sess_1";
  urlFatura: string | null = "https://invoice.stripe.test/i/in_1";
  private seq = 0;
  /** Verificador do webhook; padrão: o corpo é o JSON de um EventoStripe e a assinatura deve ser "valid". */
  verificador: (corpoBruto: string, assinatura: string | undefined) => EventoStripe = (corpo, assinatura) => {
    const evento = assinatura === "valid" ? eventoDeJson(JSON.parse(corpo)) : null;
    if (!evento) throw new WebhookAssinaturaInvalidaError();
    return evento;
  };

  falhar(op: string, erro = new GatewayError("api_error", true), uma = false) {
    this.falhas.set(op, { erro, uma });
  }

  chamadas(op: string) {
    return this.calls.filter((c) => c.op === op);
  }

  private async registrar<T>(op: string, args: unknown, fn: () => T): Promise<T> {
    this.calls.push({ op, args });
    const falha = this.falhas.get(op);
    if (falha) {
      if (falha.uma) this.falhas.delete(op);
      throw falha.erro;
    }
    return fn();
  }

  verificarEvento(corpoBruto: string, assinatura: string | undefined): EventoStripe {
    this.calls.push({ op: "verificarEvento", args: { assinatura } });
    return this.verificador(corpoBruto, assinatura);
  }

  criarProduto(i: { codigo: string; nome: string; descricao: string | null; chaveIdempotencia: string }) {
    return this.registrar("criarProduto", i, () => `prod_${i.codigo}`);
  }

  criarPreco(i: { productId: string; amountCents: number; chaveIdempotencia: string }) {
    return this.registrar("criarPreco", i, () => `price_${++this.seq}_${i.amountCents}`);
  }

  criarCliente(i: ClienteInput) {
    return this.registrar("criarCliente", i, () => `cus_${i.empresaId}`);
  }

  definirEmailCliente(customerId: string, email: string) {
    return this.registrar("definirEmailCliente", { customerId, email }, () => undefined);
  }

  criarCheckout(i: CheckoutInput) {
    return this.registrar("criarCheckout", i, () => ({ url: this.urlCheckout }));
  }

  criarAssinaturaPorFatura(i: AssinaturaPorFaturaInput) {
    return this.registrar("criarAssinaturaPorFatura", i, () => {
      const assinatura = this.nova(i.customerId, i.empresaId, i.priceIds, "send_invoice", i.trialEnd);
      return { assinatura, urlFatura: i.trialEnd ? null : this.urlFatura };
    });
  }

  criarPortal(i: { customerId: string; returnUrl: string }) {
    return this.registrar("criarPortal", i, () => ({ url: this.urlPortal }));
  }

  obterAssinatura(id: string) {
    return this.registrar("obterAssinatura", { id }, () => this.assinaturas.get(id) ?? null);
  }

  listarAssinaturas(customerId: string) {
    return this.registrar("listarAssinaturas", { customerId }, () => [...this.assinaturas.values()].filter((a) => a.customerId === customerId));
  }

  obterFatura(id: string) {
    return this.registrar("obterFatura", { id }, () => this.faturas.get(id) ?? null);
  }

  listarFaturas(customerId: string, limite: number) {
    return this.registrar("listarFaturas", { customerId, limite }, () => [...this.faturas.values()].filter((f) => f.customerId === customerId).slice(0, limite));
  }

  alterarItens(i: AlterarItensInput) {
    return this.registrar("alterarItens", i, () => {
      const atual = this.assinaturas.get(i.subscriptionId)!;
      const itens = [...atual.itens, ...i.adicionar.map((priceId) => ({ id: `si_${++this.seq}`, priceId, quantity: 1 }))];
      const nova = { ...atual, itens };
      this.assinaturas.set(atual.id, nova);
      return nova;
    });
  }

  preverAlteracao(i: { customerId: string; subscriptionId: string; adicionar: readonly string[] }) {
    return this.registrar("preverAlteracao", i, () => this.preview);
  }

  /** Cria uma assinatura no "Stripe" falso. */
  nova(customerId: string, empresaId: number, priceIds: readonly string[], collectionMethod: AssinaturaStripe["collectionMethod"] = "charge_automatically", trialEnd: Date | null = null): AssinaturaStripe {
    const id = `sub_${++this.seq}`;
    const assinatura: AssinaturaStripe = {
      id, customerId, status: trialEnd ? "trialing" : "active", collectionMethod, currentPeriodStart: new Date("2026-12-01T00:00:00Z"), currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
      trialEnd, cancelAtPeriodEnd: false, canceledAt: null, livemode: false, empresaIdMeta: empresaId,
      itens: priceIds.map((priceId) => ({ id: `si_${++this.seq}`, priceId, quantity: 1 })),
    };
    this.assinaturas.set(id, assinatura);
    return assinatura;
  }
}
