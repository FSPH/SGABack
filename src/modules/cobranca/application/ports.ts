/** Portas da cobrança (a infra Prisma e os fakes de teste as implementam). Datas em Date; centavos como número inteiro. */
import type { CobrancaAuditAction } from "../domain/auditActions.ts";
import type { PermissaoRegistrada } from "../domain/modulo.ts";
import type { Regua } from "../domain/regua.ts";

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
}

/** `repos` fora de transação; `run` agrupa várias operações (escrita + auditoria) atomicamente. */
export interface UnitOfWork {
  readonly repos: Repos;
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T>;
}
