import type { BillingModule, BillingModulePrice } from "@prisma/client";
import { cobrancaError } from "../domain/errors.ts";
import type { CatalogoRepository, ModuloComPreco, PrecoDoStripe, ModuloPatch, ModuloRecord, NovoModulo, NovoPreco, PrecoRecord } from "../application/ports.ts";
import { isPrismaCode, type Db } from "./prismaDb.ts";

const toModulo = (m: BillingModule): ModuloRecord => ({
  id: m.id, code: m.code, nome: m.nome, descricao: m.descricao, permissionModules: m.permissionModules, ativo: m.ativo, ordem: m.ordem,
  stripeProductId: m.stripeProductId, stripeSyncError: m.stripeSyncError, createdAt: m.createdAt, updatedAt: m.updatedAt,
});

const toPreco = (p: BillingModulePrice): PrecoRecord => ({
  id: p.id, moduloId: p.moduleId, amountCents: p.amountCents, currency: "brl", interval: "month", isCurrent: p.isCurrent,
  motivo: p.motivo, createdBy: p.createdBy, stripePriceId: p.stripePriceId, stripeSyncError: p.stripeSyncError, createdAt: p.createdAt,
});

const comPreco = (m: BillingModule & { prices: BillingModulePrice[] }): ModuloComPreco => ({
  ...toModulo(m),
  precoAtual: m.prices[0] ? toPreco(m.prices[0]) : null,
});

const PRECO_ATUAL = { prices: { where: { isCurrent: true }, take: 1 } } as const;

/** billing_modules / billing_module_prices. O CHECK do banco (centavos > 0, brl, month) e o índice parcial (uma versão corrente) são a última barreira. */
export class PrismaCatalogoRepository implements CatalogoRepository {
  constructor(private readonly db: Db) {}

  async list(): Promise<ModuloComPreco[]> {
    const rows = await this.db.billingModule.findMany({ include: PRECO_ATUAL, orderBy: [{ ordem: "asc" }, { id: "asc" }] });
    return rows.map(comPreco);
  }

  async findById(id: number): Promise<ModuloComPreco | null> {
    const row = await this.db.billingModule.findUnique({ where: { id }, include: PRECO_ATUAL });
    return row ? comPreco(row) : null;
  }

  async create(data: NovoModulo): Promise<ModuloRecord> {
    try {
      const row = await this.db.billingModule.create({ data: { ...data, permissionModules: [...data.permissionModules] } });
      return toModulo(row);
    } catch (e) {
      if (isPrismaCode(e, "P2002")) throw cobrancaError.conflict("MODULO_CODE_IN_USE", "Já existe um módulo com este código");
      throw e;
    }
  }

  async update(id: number, patch: ModuloPatch): Promise<ModuloRecord | null> {
    const { count } = await this.db.billingModule.updateMany({
      where: { id },
      data: { ...patch, permissionModules: patch.permissionModules ? [...patch.permissionModules] : undefined },
    });
    if (count === 0) return null;
    const row = await this.db.billingModule.findUnique({ where: { id } });
    return row ? toModulo(row) : null;
  }

  async listPrecos(moduloId: number): Promise<PrecoRecord[]> {
    const rows = await this.db.billingModulePrice.findMany({ where: { moduleId: moduloId }, orderBy: { id: "desc" } });
    return rows.map(toPreco);
  }

  async aposentarPrecoAtual(moduloId: number): Promise<void> {
    await this.db.billingModulePrice.updateMany({ where: { moduleId: moduloId, isCurrent: true }, data: { isCurrent: false } });
  }

  async criarPreco(data: NovoPreco): Promise<PrecoRecord> {
    try {
      const row = await this.db.billingModulePrice.create({
        data: { moduleId: data.moduloId, amountCents: data.amountCents, currency: "brl", interval: "month", isCurrent: true, motivo: data.motivo, createdBy: data.createdBy },
      });
      return toPreco(row);
    } catch (e) {
      if (isPrismaCode(e, "P2002")) throw cobrancaError.conflict("PRECO_CONCORRENTE", "O preço foi alterado por outra operação; tente novamente");
      throw e;
    }
  }

  async definirStripeProduct(moduloId: number, r: { productId: string } | { erro: string }): Promise<void> {
    await this.db.billingModule.update({
      where: { id: moduloId },
      data: "productId" in r ? { stripeProductId: r.productId, stripeSyncError: null } : { stripeSyncError: r.erro },
    });
  }

  async definirStripePrice(precoId: number, r: { priceId: string } | { erro: string }): Promise<void> {
    await this.db.billingModulePrice.update({
      where: { id: precoId },
      data: "priceId" in r ? { stripePriceId: r.priceId, stripeSyncError: null } : { stripeSyncError: r.erro },
    });
  }

  async findPrecosPorStripeIds(stripePriceIds: readonly string[]): Promise<PrecoDoStripe[]> {
    if (stripePriceIds.length === 0) return [];
    const rows = await this.db.billingModulePrice.findMany({ where: { stripePriceId: { in: [...stripePriceIds] } }, select: { id: true, moduleId: true, stripePriceId: true } });
    return rows.map((r) => ({ precoId: r.id, moduloId: r.moduleId, stripePriceId: r.stripePriceId as string }));
  }
}
