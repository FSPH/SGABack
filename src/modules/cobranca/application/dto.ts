/** Formato JSON das respostas (datas ISO, sem campos internos). Os nomes são o contrato com o front. */
import type { Regua, ReguaParcial } from "../domain/regua.ts";
import type { Banner } from "../domain/banner.ts";
import type { MetodoPagamento } from "../domain/stripeModelos.ts";
import type { EstadoAssinatura, ModuloOferecido, PreviewAlteracao } from "./AssinaturaService.ts";
import type { ContaComEmpresa, FaturaRecord, ModuloComPreco, ModuloRecord, PrecoRecord } from "./ports.ts";

export interface PrecoDto {
  id: number;
  moduloId: number;
  amountCents: number;
  currency: "brl";
  interval: "month";
  isCurrent: boolean;
  motivo: string | null;
  createdBy: number | null;
  createdAt: string;
  /** Espelho no Stripe (null = pendente de sincronização). */
  stripePriceId: string | null;
  stripeSyncError: string | null;
}

export interface ModuloDto {
  id: number;
  code: string;
  nome: string;
  descricao: string | null;
  permissionModules: string[];
  ativo: boolean;
  ordem: number;
  createdAt: string;
  updatedAt: string;
  stripeProductId: string | null;
  stripeSyncError: string | null;
  /** Product e preço vigente (se houver) já criados no Stripe. */
  stripeSincronizado: boolean;
  precoAtual: PrecoDto | null;
}

export const precoDto = (p: PrecoRecord): PrecoDto => ({
  id: p.id, moduloId: p.moduloId, amountCents: p.amountCents, currency: p.currency, interval: p.interval,
  isCurrent: p.isCurrent, motivo: p.motivo, createdBy: p.createdBy, createdAt: p.createdAt.toISOString(),
  stripePriceId: p.stripePriceId, stripeSyncError: p.stripeSyncError,
});

export const moduloDto = (m: ModuloRecord | ModuloComPreco): ModuloDto => {
  const preco = "precoAtual" in m ? m.precoAtual : null;
  return {
    id: m.id, code: m.code, nome: m.nome, descricao: m.descricao, permissionModules: [...m.permissionModules], ativo: m.ativo, ordem: m.ordem,
    createdAt: m.createdAt.toISOString(), updatedAt: m.updatedAt.toISOString(),
    stripeProductId: m.stripeProductId, stripeSyncError: m.stripeSyncError,
    stripeSincronizado: m.stripeProductId !== null && (preco === null || preco.stripePriceId !== null),
    precoAtual: preco ? precoDto(preco) : null,
  };
};

export interface ContaDto {
  empresaId: number;
  empresaNome: string;
  empresaSlug: string;
  empresaAtiva: boolean;
  exempt: boolean;
  exemptReason: string | null;
  trialEndsAt: string | null;
  accessState: string;
  accessStateSince: string;
  nextReviewAt: string | null;
  factsVerifiedAt: string | null;
  entitlementsVersion: number;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const contaDto = (c: ContaComEmpresa): ContaDto => ({
  empresaId: c.empresaId, empresaNome: c.empresaNome, empresaSlug: c.empresaSlug, empresaAtiva: c.empresaAtiva, exempt: c.exempt, exemptReason: c.exemptReason,
  trialEndsAt: iso(c.trialEndsAt), accessState: c.accessState, accessStateSince: c.accessStateSince.toISOString(), nextReviewAt: iso(c.nextReviewAt),
  factsVerifiedAt: iso(c.factsVerifiedAt), entitlementsVersion: c.entitlementsVersion,
});

export interface ContaDetalheDto extends ContaDto {
  reguaEfetiva: Regua;
  reguaOverride: ReguaParcial | null;
}

// ── empresa: /api/admin/assinatura ──────────────────────────────────────────────

export interface FaturaDto {
  id: string;
  status: string;
  amountDueCents: number;
  amountPaidCents: number;
  currency: string;
  dueDate: string | null;
  paidAt: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  hostedInvoiceUrl: string | null;
}

export const faturaDto = (f: FaturaRecord): FaturaDto => ({
  id: f.stripeInvoiceId, status: f.status, amountDueCents: f.amountDueCents, amountPaidCents: f.amountPaidCents, currency: f.currency,
  dueDate: iso(f.dueDate), paidAt: iso(f.paidAt), periodStart: iso(f.periodStart), periodEnd: iso(f.periodEnd), hostedInvoiceUrl: f.hostedInvoiceUrl,
});

export interface AssinaturaEstadoDto {
  exempt: boolean;
  accessState: string;
  accessStateSince: string;
  trialEndsAt: string | null;
  metodo: MetodoPagamento | null;
  assinatura: {
    status: string;
    collectionMethod: string | null;
    currentPeriodEnd: string | null;
    trialEnd: string | null;
    cancelAtPeriodEnd: boolean;
    canceledAt: string | null;
  } | null;
  modulosContratados: Array<{ code: string; nome: string; amountCents: number; quantity: number; pendingRemovalAt: string | null }>;
  totalMensalCents: number;
  currency: "brl";
  banner: Banner | null;
  faturaAberta: FaturaDto | null;
  integracaoDisponivel: boolean;
}

export const assinaturaEstadoDto = (e: EstadoAssinatura): AssinaturaEstadoDto => ({
  exempt: e.exempt, accessState: e.accessState, accessStateSince: e.accessStateSince.toISOString(), trialEndsAt: iso(e.trialEndsAt), metodo: e.metodo,
  assinatura: e.assinatura && {
    status: e.assinatura.status, collectionMethod: e.assinatura.collectionMethod, currentPeriodEnd: iso(e.assinatura.currentPeriodEnd), trialEnd: iso(e.assinatura.trialEnd),
    cancelAtPeriodEnd: e.assinatura.cancelAtPeriodEnd, canceledAt: iso(e.assinatura.canceledAt),
  },
  modulosContratados: (e.assinatura?.itens ?? []).map((i) => ({ code: i.moduloCode, nome: i.moduloNome, amountCents: i.amountCents, quantity: i.quantity, pendingRemovalAt: iso(i.pendingRemovalAt) })),
  totalMensalCents: e.totalMensalCents, currency: "brl", banner: e.banner, faturaAberta: e.faturaAberta ? faturaDto(e.faturaAberta) : null, integracaoDisponivel: e.integracaoDisponivel,
});

export interface ModuloContratavelDto {
  code: string;
  nome: string;
  descricao: string | null;
  amountCents: number;
  currency: "brl";
  interval: "month";
  contratado: boolean;
  pendingRemovalAt: string | null;
  disponivel: boolean;
}

export const moduloContratavelDto = (o: ModuloOferecido): ModuloContratavelDto => ({
  code: o.modulo.code, nome: o.modulo.nome, descricao: o.modulo.descricao, amountCents: o.amountCents, currency: "brl", interval: "month",
  contratado: o.contratado, pendingRemovalAt: iso(o.pendingRemovalAt), disponivel: o.disponivel,
});

export const previewAlteracaoDto = (p: PreviewAlteracao) => ({
  adicionar: [...p.adicionar], removerNoFimDoPeriodo: [...p.removerNoFimDoPeriodo], efetivoEm: iso(p.efetivoEm),
  preview: p.preview && {
    currency: p.preview.currency, totalCents: p.preview.totalCents, amountDueCents: p.preview.amountDueCents, dataCobranca: iso(p.preview.dataCobranca),
    linhas: p.preview.linhas.map((l) => ({ descricao: l.descricao, amountCents: l.amountCents, proration: l.proration })),
  },
});
