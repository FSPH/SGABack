import type { Prisma } from "@prisma/client";
import type { ContaComEmpresa, ContaRecord, ContaRepository, FiltroContas, MudancaDeEstado } from "../application/ports.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import type { Db } from "./prismaDb.ts";

type Row = Prisma.BillingContaGetPayload<object>;

const toRecord = (r: Row): ContaRecord => ({
  id: r.id, empresaId: r.empresaId, exempt: r.exempt, exemptReason: r.exemptReason, trialEndsAt: r.trialEndsAt, accessState: r.accessState as EstadoAcesso,
  accessStateSince: r.accessStateSince, nextReviewAt: r.nextReviewAt, factsVerifiedAt: r.factsVerifiedAt, entitlementsVersion: r.entitlementsVersion,
  stripeCustomerId: r.stripeCustomerId, livemode: r.livemode, createdAt: r.createdAt,
});

const withEmpresa = { empresa: { select: { nome: true, slug: true, isActive: true } } } as const;
type RowComEmpresa = Prisma.BillingContaGetPayload<{ include: typeof withEmpresa }>;

const toComEmpresa = (r: RowComEmpresa): ContaComEmpresa => ({ ...toRecord(r), empresaNome: r.empresa.nome, empresaSlug: r.empresa.slug, empresaAtiva: r.empresa.isActive });

/** billing_contas (global: o empresaId é sempre explícito). */
export class PrismaContaRepository implements ContaRepository {
  constructor(private readonly db: Db) {}

  async findByEmpresaId(empresaId: number) {
    const r = await this.db.billingConta.findUnique({ where: { empresaId } });
    return r ? toRecord(r) : null;
  }

  async listar(filtro: FiltroContas) {
    const busca = filtro.busca?.trim();
    const rows = await this.db.billingConta.findMany({
      where: {
        ...(filtro.estado ? { accessState: filtro.estado } : {}),
        ...(filtro.isenta === undefined ? {} : { exempt: filtro.isenta }),
        ...(busca ? { empresa: { OR: [{ nome: { contains: busca, mode: "insensitive" as const } }, { slug: { contains: busca, mode: "insensitive" as const } }] } } : {}),
      },
      include: withEmpresa,
      orderBy: { empresaId: "asc" },
    });
    return rows.map(toComEmpresa);
  }

  async obter(empresaId: number) {
    const r = await this.db.billingConta.findUnique({ where: { empresaId }, include: withEmpresa });
    return r ? toComEmpresa(r) : null;
  }

  async criarSeNaoExiste(data: { empresaId: number; trialEndsAt: Date | null; accessState: EstadoAcesso; since: Date }) {
    const r = await this.db.billingConta.upsert({
      where: { empresaId: data.empresaId },
      update: {},
      create: { empresaId: data.empresaId, trialEndsAt: data.trialEndsAt, accessState: data.accessState, accessStateSince: data.since },
    });
    return toRecord(r);
  }

  async definirIsencao(contaId: number, data: { exempt: boolean; motivo: string | null; by: number | null }) {
    const r = await this.db.billingConta.update({
      where: { id: contaId },
      data: {
        exempt: data.exempt, exemptReason: data.exempt ? data.motivo : null, exemptBy: data.exempt ? data.by : null,
        accessState: data.exempt ? "ISENTA" : "TRIAL", accessStateSince: new Date(), nextReviewAt: null, entitlementsVersion: { increment: 1 },
      },
    });
    return toRecord(r);
  }

  async definirTrial(contaId: number, trialEndsAt: Date | null) {
    const r = await this.db.billingConta.update({ where: { id: contaId }, data: { trialEndsAt, nextReviewAt: null, entitlementsVersion: { increment: 1 } } });
    return toRecord(r);
  }

  async aplicarEstado(contaId: number, m: MudancaDeEstado) {
    const { count } = await this.db.billingConta.updateMany({
      where: { id: contaId, accessState: m.de },
      data: { accessState: m.para, accessStateSince: m.since, nextReviewAt: m.nextReviewAt, entitlementsVersion: { increment: 1 } },
    });
    return count > 0;
  }

  async reagendar(contaId: number, nextReviewAt: Date) {
    await this.db.billingConta.update({ where: { id: contaId }, data: { nextReviewAt } });
  }

  async findByStripeCustomerId(customerId: string) {
    const r = await this.db.billingConta.findUnique({ where: { stripeCustomerId: customerId } });
    return r ? toRecord(r) : null;
  }

  async definirStripeCustomer(contaId: number, customerId: string, livemode: boolean) {
    const { count } = await this.db.billingConta.updateMany({ where: { id: contaId, stripeCustomerId: null }, data: { stripeCustomerId: customerId, livemode } });
    return count > 0;
  }

  async marcarFatosVerificados(contaId: number, at: Date) {
    await this.db.billingConta.update({ where: { id: contaId }, data: { factsVerifiedAt: at } });
  }

  async travarEmpresa(empresaId: number) {
    // namespace 7301 = cobrança, chave = empresa; sem tabela envolvida
    await this.db.$executeRaw`/* tenant-ok: advisory lock */ SELECT pg_advisory_xact_lock(7301, ${empresaId})`;
  }
}
