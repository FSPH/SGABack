import type { AssinaturaRecord, CobrancaFatosRepository } from "../application/ports.ts";
import { statusVigente } from "../domain/assinatura.ts";
import type { Db } from "./prismaDb.ts";

/** Fatos de cobrança de uma conta (faturas em aberto e assinatura), lidos do banco; o Stripe os alimenta (fatia seguinte). */
export class PrismaFatosRepository implements CobrancaFatosRepository {
  constructor(private readonly db: Db) {}

  async faturasAbertas(contaId: number) {
    return this.db.billingInvoice.findMany({ where: { contaId, status: "open" }, select: { dueDate: true } });
  }

  async assinaturaAtual(contaId: number): Promise<AssinaturaRecord | null> {
    const rows = await this.db.billingSubscription.findMany({
      where: { contaId },
      orderBy: { id: "desc" },
      include: { items: { select: { module: { select: { permissionModules: true } } } } },
    });
    const r = rows.find((x) => statusVigente(x.status)) ?? rows[0];
    if (!r) return null;
    return {
      status: r.status, currentPeriodEnd: r.currentPeriodEnd, canceledAt: r.canceledAt,
      chavesContratadas: [...new Set(r.items.flatMap((i) => i.module.permissionModules))],
    };
  }
}
