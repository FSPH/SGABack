/** Portas da cobrança (a infra Prisma e os fakes de teste as implementam). Datas em Date; centavos como número inteiro. */
import type { CobrancaAuditAction } from "../domain/auditActions.ts";
import type { PermissaoRegistrada } from "../domain/modulo.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import type { Regua, ReguaParcial } from "../domain/regua.ts";

export interface ModuloRecord {
  readonly id: number;
  readonly code: string;
  readonly nome: string;
  readonly descricao: string | null;
  /** Chaves do catálogo de permissões que o módulo libera. */
  readonly permissionModules: readonly string[];
  readonly ativo: boolean;
  readonly ordem: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PrecoRecord {
  readonly id: number;
  readonly moduloId: number;
  readonly amountCents: number;
  readonly currency: "brl";
  readonly interval: "month";
  readonly isCurrent: boolean;
  readonly motivo: string | null;
  readonly createdBy: number | null;
  readonly createdAt: Date;
}

export interface ModuloComPreco extends ModuloRecord {
  readonly precoAtual: PrecoRecord | null;
}

export interface NovoModulo {
  readonly code: string;
  readonly nome: string;
  readonly descricao: string | null;
  readonly permissionModules: readonly string[];
  readonly ativo: boolean;
  readonly ordem: number;
}

/** `code` é imutável (identifica o módulo em assinaturas e no Stripe). */
export type ModuloPatch = Partial<Omit<NovoModulo, "code">>;

export interface NovoPreco {
  readonly moduloId: number;
  readonly amountCents: number;
  readonly motivo: string;
  readonly createdBy: number | null;
}

export interface CatalogoRepository {
  /** Módulos (ordem, depois id) com o preço corrente. */
  list(): Promise<ModuloComPreco[]>;
  findById(id: number): Promise<ModuloComPreco | null>;
  /** code repetido => CobrancaError conflict MODULO_CODE_IN_USE. */
  create(data: NovoModulo): Promise<ModuloRecord>;
  update(id: number, patch: ModuloPatch): Promise<ModuloRecord | null>;
  /** Histórico de preços, do mais novo ao mais antigo. */
  listPrecos(moduloId: number): Promise<PrecoRecord[]>;
  /** Aposenta o preço corrente (is_current = false); a linha não é alterada em mais nada (imutável). */
  aposentarPrecoAtual(moduloId: number): Promise<void>;
  /** Insere a nova versão corrente; corrida (outra versão corrente) => CobrancaError conflict PRECO_CONCORRENTE. */
  criarPreco(data: NovoPreco): Promise<PrecoRecord>;
}

export interface ReguaRepository {
  getGlobal(): Promise<Regua | null>;
  saveGlobal(regua: Regua, updatedBy: number | null): Promise<void>;
  /** Override da empresa (campos null herdam do global); null = sem override. */
  getOverride(empresaId: number): Promise<ReguaParcial | null>;
  saveOverride(empresaId: number, override: ReguaParcial, updatedBy: number | null): Promise<void>;
  /** true se havia override. */
  deleteOverride(empresaId: number): Promise<boolean>;
}

export interface ContaRecord {
  readonly id: number;
  readonly empresaId: number;
  readonly exempt: boolean;
  readonly exemptReason: string | null;
  readonly trialEndsAt: Date | null;
  readonly accessState: EstadoAcesso;
  readonly accessStateSince: Date;
  readonly nextReviewAt: Date | null;
  readonly factsVerifiedAt: Date | null;
  readonly entitlementsVersion: number;
  readonly createdAt: Date;
}

export interface ContaComEmpresa extends ContaRecord {
  readonly empresaNome: string;
  readonly empresaSlug: string;
  readonly empresaAtiva: boolean;
}

export interface FiltroContas {
  readonly estado?: EstadoAcesso;
  readonly isenta?: boolean;
  /** Trecho do nome ou do slug. */
  readonly busca?: string;
}

export interface MudancaDeEstado {
  readonly de: EstadoAcesso;
  readonly para: EstadoAcesso;
  readonly since: Date;
  readonly nextReviewAt: Date;
}

export interface ContaRepository {
  findByEmpresaId(empresaId: number): Promise<ContaRecord | null>;
  listar(filtro: FiltroContas): Promise<ContaComEmpresa[]>;
  obter(empresaId: number): Promise<ContaComEmpresa | null>;
  /** Idempotente: se já existe conta, devolve a existente. */
  criarSeNaoExiste(data: { empresaId: number; trialEndsAt: Date | null; accessState: EstadoAcesso; since: Date }): Promise<ContaRecord>;
  /** exempt true => ISENTA; false => volta a TRIAL (a reavaliação recalcula). Incrementa entitlements_version. */
  definirIsencao(contaId: number, data: { exempt: boolean; motivo: string | null; by: number | null }): Promise<ContaRecord>;
  definirTrial(contaId: number, trialEndsAt: Date | null): Promise<ContaRecord>;
  /** Grava o resultado da avaliação SE o estado ainda é `de` (otimista): false = outro processo mudou antes. Muda o estado => incrementa entitlements_version. */
  aplicarEstado(contaId: number, m: MudancaDeEstado): Promise<boolean>;
  /** Só reagenda a próxima revisão (estado igual). */
  reagendar(contaId: number, nextReviewAt: Date): Promise<void>;
}

export interface FaturaAbertaRecord {
  readonly dueDate: Date | null;
}

export interface AssinaturaRecord {
  readonly status: string;
  readonly currentPeriodEnd: Date | null;
  readonly canceledAt: Date | null;
  /** Chaves de permissão dos módulos contratados (itens da assinatura). */
  readonly chavesContratadas: readonly string[];
}

export interface CobrancaFatosRepository {
  /** Faturas com status open da conta. */
  faturasAbertas(contaId: number): Promise<FaturaAbertaRecord[]>;
  /** A assinatura mais relevante: a vigente (se houver), senão a mais recente. */
  assinaturaAtual(contaId: number): Promise<AssinaturaRecord | null>;
}

export interface HistoricoEstadoEntry {
  readonly contaId: number;
  readonly de: EstadoAcesso | null;
  readonly para: EstadoAcesso;
  readonly reason: string;
  readonly source: "sistema" | "stripe" | "super_admin";
  readonly actorUserId: number | null;
  readonly details: Record<string, unknown> | null;
}

export interface HistoricoRepository {
  record(entry: HistoricoEstadoEntry): Promise<void>;
}

export interface AuditEntry {
  /** null = ação global (catálogo, régua). */
  readonly empresaId: number | null;
  readonly actorUserId: number | null;
  readonly action: CobrancaAuditAction;
  readonly motivo: string | null;
  readonly details: Record<string, unknown> | null;
}

export interface AuditRepository {
  record(entry: AuditEntry): Promise<void>;
}

export interface PermissionRegistryPort {
  list(): readonly PermissaoRegistrada[];
}

export interface Repos {
  readonly catalogo: CatalogoRepository;
  readonly regua: ReguaRepository;
  readonly auditoria: AuditRepository;
  readonly contas: ContaRepository;
  readonly fatos: CobrancaFatosRepository;
  readonly historico: HistoricoRepository;
}

/** `repos` fora de transação; `run` agrupa várias operações (escrita + auditoria) atomicamente. */
export interface UnitOfWork {
  readonly repos: Repos;
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T>;
}

export interface Clock {
  now(): Date;
}
