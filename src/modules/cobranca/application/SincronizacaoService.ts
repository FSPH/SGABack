import type { AssinaturaStripe, FaturaStripe } from "../domain/stripeModelos.ts";
import type { ContaRecord, ItemResolvido, Repos } from "./ports.ts";

/**
 * Grava no banco o que o Stripe disse (assinatura + itens e faturas), SEMPRE dentro da transação do chamador (webhook, reconciliação, alteração de
 * módulos): `repos` é o da transação. Valores são gravados como vieram (centavos do Stripe, nunca recalculados). Toda escrita tem a guarda monotônica
 * (`at` anterior ao já gravado é descartado).
 */
export class SincronizacaoService {
  /** Itens do Stripe => módulo + versão de preço do catálogo (item de preço desconhecido não é módulo nosso: ignorado, com aviso). */
  private async resolverItens(repos: Repos, snap: AssinaturaStripe): Promise<ItemResolvido[]> {
    const precos = await repos.catalogo.findPrecosPorStripeIds(snap.itens.map((i) => i.priceId));
    const porStripe = new Map(precos.map((p) => [p.stripePriceId, p]));
    const porModulo = new Map<number, ItemResolvido>();
    for (const item of snap.itens) {
      const preco = porStripe.get(item.priceId);
      if (!preco) {
        console.warn(`[cobranca] item do Stripe sem preço no catálogo (ignorado) assinatura=${snap.id} item=${item.id}`);
        continue;
      }
      porModulo.set(preco.moduloId, { moduloId: preco.moduloId, precoId: preco.precoId, stripeItemId: item.id, stripePriceId: item.priceId, quantity: item.quantity });
    }
    return [...porModulo.values()];
  }

  /** false = descartada por ser mais antiga que o fato já gravado. */
  async aplicarAssinatura(repos: Repos, conta: ContaRecord, snap: AssinaturaStripe, at: Date): Promise<boolean> {
    return repos.assinaturas.aplicar(conta.id, snap, await this.resolverItens(repos, snap), at);
  }

  async aplicarFatura(repos: Repos, conta: ContaRecord, snap: FaturaStripe, at: Date): Promise<boolean> {
    const assinaturaId = snap.subscriptionId ? await repos.assinaturas.idPorStripeId(snap.subscriptionId) : null;
    return repos.faturas.aplicar(conta.id, assinaturaId, snap, at);
  }
}
