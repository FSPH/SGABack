import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { precoEmCentavos, DinheiroInvalidoError } from "../domain/dinheiro.ts";
import { cobrancaError } from "../domain/errors.ts";
import { CODES_RESERVADOS, MODULO_CODE_PATTERN, problemasDasChaves } from "../domain/modulo.ts";
import { exigirMotivo } from "./motivo.ts";
import type { ModuloComPreco, ModuloPatch, ModuloRecord, NovoModulo, PermissionRegistryPort, PrecoRecord, UnitOfWork } from "./ports.ts";

export interface ModuloInput {
  readonly code: string;
  readonly nome: string;
  readonly descricao?: string | null;
  readonly permissionModules?: readonly string[];
  readonly ativo?: boolean;
  readonly ordem?: number;
  readonly motivo?: string | null;
}

export type ModuloUpdateInput = Partial<Omit<ModuloInput, "code">>;

/** Catálogo de módulos cobráveis e versões de preço (somente super-admin; o guard está no http). Toda mudança grava billing_audit_log na MESMA transação. */
export class CatalogoService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly registro: PermissionRegistryPort,
  ) {}

  listar(): Promise<ModuloComPreco[]> {
    return this.uow.repos.catalogo.list();
  }

  async obter(id: number): Promise<ModuloComPreco> {
    const modulo = await this.uow.repos.catalogo.findById(id);
    if (!modulo) throw cobrancaError.notFound("Módulo não encontrado");
    return modulo;
  }

  async criar(atorId: number | null, input: ModuloInput): Promise<ModuloRecord> {
    const code = input.code.trim();
    if (!MODULO_CODE_PATTERN.test(code)) throw cobrancaError.validation("Código inválido (minúsculas, dígitos e _; 2 a 40 caracteres)", "INVALID_CODE");
    if (CODES_RESERVADOS.includes(code)) throw cobrancaError.invalid("RESERVED_CODE", "Código reservado ao Núcleo");
    const novo: NovoModulo = {
      code,
      nome: this.nome(input.nome),
      descricao: this.descricao(input.descricao),
      permissionModules: this.chaves(input.permissionModules ?? []),
      ativo: input.ativo ?? true,
      ordem: this.ordem(input.ordem ?? 0),
    };
    return this.uow.run(async (repos) => {
      const criado = await repos.catalogo.create(novo);
      await repos.auditoria.record({
        empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.MODULO_CRIADO, motivo: input.motivo?.trim() || null,
        details: { moduloId: criado.id, code: criado.code, permissionModules: criado.permissionModules, ativo: criado.ativo, ordem: criado.ordem },
      });
      return criado;
    });
  }

  async atualizar(atorId: number | null, id: number, input: ModuloUpdateInput): Promise<ModuloRecord> {
    const patch: { -readonly [K in keyof ModuloPatch]: ModuloPatch[K] } = {};
    if (input.nome !== undefined) patch.nome = this.nome(input.nome);
    if (input.descricao !== undefined) patch.descricao = this.descricao(input.descricao);
    if (input.permissionModules !== undefined) patch.permissionModules = this.chaves(input.permissionModules);
    if (input.ativo !== undefined) patch.ativo = input.ativo;
    if (input.ordem !== undefined) patch.ordem = this.ordem(input.ordem);
    if (Object.keys(patch).length === 0) throw cobrancaError.validation("Nada para atualizar");
    return this.uow.run(async (repos) => {
      const antes = await repos.catalogo.findById(id);
      if (!antes) throw cobrancaError.notFound("Módulo não encontrado");
      const depois = await repos.catalogo.update(id, patch);
      if (!depois) throw cobrancaError.notFound("Módulo não encontrado");
      await repos.auditoria.record({
        empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.MODULO_ATUALIZADO, motivo: input.motivo?.trim() || null,
        details: { moduloId: id, code: antes.code, campos: Object.keys(patch), antes: pick(antes, patch), depois: pick(depois, patch) },
      });
      return depois;
    });
  }

  async listarPrecos(moduloId: number): Promise<PrecoRecord[]> {
    await this.obter(moduloId);
    return this.uow.repos.catalogo.listPrecos(moduloId);
  }

  /** Nova versão de preço (a anterior é aposentada, nunca editada). Preço igual ao corrente é conflito. Motivo obrigatório. */
  async novoPreco(atorId: number | null, moduloId: number, input: { amountCents: number; motivo: string | null }): Promise<PrecoRecord> {
    const motivo = exigirMotivo(input.motivo);
    let amountCents: number;
    try {
      amountCents = precoEmCentavos(input.amountCents);
    } catch (e) {
      if (e instanceof DinheiroInvalidoError) throw cobrancaError.validation(e.message, "INVALID_PRICE");
      throw e;
    }
    return this.uow.run(async (repos) => {
      const modulo = await repos.catalogo.findById(moduloId);
      if (!modulo) throw cobrancaError.notFound("Módulo não encontrado");
      const atual = modulo.precoAtual;
      if (atual && atual.amountCents === amountCents) throw cobrancaError.conflict("PRECO_IGUAL", "O preço informado é igual ao preço atual");
      if (atual) await repos.catalogo.aposentarPrecoAtual(moduloId);
      const criado = await repos.catalogo.criarPreco({ moduloId, amountCents, motivo, createdBy: atorId });
      await repos.auditoria.record({
        empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.PRECO_CRIADO, motivo,
        details: { moduloId, code: modulo.code, precoId: criado.id, de: atual?.amountCents ?? null, para: amountCents, currency: "brl", interval: "month" },
      });
      return criado;
    });
  }

  private nome(valor: string): string {
    const nome = valor.trim();
    if (nome.length < 2 || nome.length > 80) throw cobrancaError.validation("Nome deve ter de 2 a 80 caracteres", "INVALID_NAME");
    return nome;
  }

  private descricao(valor: string | null | undefined): string | null {
    const d = valor?.trim() ?? "";
    if (d.length > 500) throw cobrancaError.validation("Descrição deve ter no máximo 500 caracteres", "INVALID_DESCRIPTION");
    return d === "" ? null : d;
  }

  private ordem(valor: number): number {
    if (!Number.isInteger(valor) || valor < 0 || valor > 9999) throw cobrancaError.validation("Ordem deve ser um inteiro de 0 a 9999", "INVALID_ORDER");
    return valor;
  }

  private chaves(chaves: readonly string[]): string[] {
    const problemas = problemasDasChaves(chaves, this.registro.list());
    if (problemas.length > 0) throw cobrancaError.invalid("INVALID_PERMISSION_KEYS", `Chaves de permissão inválidas: ${problemas.join("; ")}`);
    return [...chaves];
  }
}

function pick(modulo: ModuloRecord, patch: ModuloPatch): Record<string, unknown> {
  return Object.fromEntries(Object.keys(patch).map((campo) => [campo, modulo[campo as keyof ModuloPatch]]));
}
