import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { precoEmCentavos, DinheiroInvalidoError } from "../domain/dinheiro.ts";
import { cobrancaError, GatewayError } from "../domain/errors.ts";
import { CODES_RESERVADOS, MODULO_CODE_PATTERN, problemasDasChaves } from "../domain/modulo.ts";
import { exigirMotivo } from "./motivo.ts";
import type { ModuloComPreco, ModuloPatch, ModuloRecord, NovoModulo, PaymentGateway, PermissionRegistryPort, PrecoRecord, UnitOfWork } from "./ports.ts";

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

/**
 * Catálogo de módulos cobráveis e versões de preço (somente super-admin; o guard está no http). Toda mudança grava billing_audit_log na MESMA transação.
 * Espelho no Stripe (Product por módulo, Price por versão de preço): criado DEPOIS de gravar localmente, com idempotency key e tolerante a falha
 * (o módulo/preço fica pendente, com o código do erro, e `sincronizar` tenta de novo). Sem gateway (cobrança desligada) tudo fica pendente.
 */
export class CatalogoService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly registro: PermissionRegistryPort,
    private readonly gateway: PaymentGateway | null = null,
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
    const criado = await this.uow.run(async (repos) => {
      const modulo = await repos.catalogo.create(novo);
      await repos.auditoria.record({
        empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.MODULO_CRIADO, motivo: input.motivo?.trim() || null,
        details: { moduloId: modulo.id, code: modulo.code, permissionModules: modulo.permissionModules, ativo: modulo.ativo, ordem: modulo.ordem },
      });
      return modulo;
    });
    await this.sincronizarTolerante(criado.id);
    return (await this.uow.repos.catalogo.findById(criado.id)) ?? criado;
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
    const criado = await this.uow.run(async (repos) => {
      const modulo = await repos.catalogo.findById(moduloId);
      if (!modulo) throw cobrancaError.notFound("Módulo não encontrado");
      const atual = modulo.precoAtual;
      if (atual && atual.amountCents === amountCents) throw cobrancaError.conflict("PRECO_IGUAL", "O preço informado é igual ao preço atual");
      if (atual) await repos.catalogo.aposentarPrecoAtual(moduloId);
      const preco = await repos.catalogo.criarPreco({ moduloId, amountCents, motivo, createdBy: atorId });
      await repos.auditoria.record({
        empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.PRECO_CRIADO, motivo,
        details: { moduloId, code: modulo.code, precoId: preco.id, de: atual?.amountCents ?? null, para: amountCents, currency: "brl", interval: "month" },
      });
      return preco;
    });
    await this.sincronizarTolerante(moduloId);
    return (await this.uow.repos.catalogo.listPrecos(moduloId)).find((p) => p.id === criado.id) ?? criado;
  }

  /** Sincroniza (de novo) o Product do módulo e o Price corrente com o Stripe. Falha => 502 (o código do erro fica gravado no módulo/preço). */
  async sincronizar(atorId: number | null, moduloId: number): Promise<ModuloComPreco> {
    if (!this.gateway) throw cobrancaError.unavailable();
    await this.obter(moduloId);
    try {
      await this.sincronizarStripe(moduloId, this.gateway);
    } catch (e) {
      if (e instanceof GatewayError) throw cobrancaError.upstream("STRIPE_SYNC_FAILED", "Não foi possível sincronizar com o Stripe; tente novamente");
      throw e;
    }
    await this.uow.repos.auditoria.record({ empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.MODULO_SINCRONIZADO, motivo: null, details: { moduloId } });
    return this.obter(moduloId);
  }

  private async sincronizarTolerante(moduloId: number): Promise<void> {
    if (!this.gateway) return;
    try {
      await this.sincronizarStripe(moduloId, this.gateway);
    } catch (e) {
      console.error(`[cobranca] sincronização do módulo ${moduloId} com o Stripe ficou pendente: ${e instanceof GatewayError ? e.code : "erro inesperado"}`);
    }
  }

  /** Product (se faltar) e depois o Price corrente (se faltar). Cada etapa grava o resultado; a falha grava só o código e propaga. */
  private async sincronizarStripe(moduloId: number, gateway: PaymentGateway): Promise<void> {
    const { catalogo } = this.uow.repos;
    const modulo = await catalogo.findById(moduloId);
    if (!modulo) return;
    let productId = modulo.stripeProductId;
    if (!productId) {
      try {
        productId = await gateway.criarProduto({ codigo: modulo.code, nome: modulo.nome, descricao: modulo.descricao, chaveIdempotencia: `modulo-${modulo.code}-product` });
      } catch (e) {
        await catalogo.definirStripeProduct(moduloId, { erro: e instanceof GatewayError ? e.code : "unknown" });
        throw e;
      }
      await catalogo.definirStripeProduct(moduloId, { productId });
    }
    const preco = modulo.precoAtual;
    if (preco && !preco.stripePriceId) {
      try {
        const priceId = await gateway.criarPreco({ productId, amountCents: preco.amountCents, chaveIdempotencia: `preco-${preco.id}-price` });
        await catalogo.definirStripePrice(preco.id, { priceId });
      } catch (e) {
        await catalogo.definirStripePrice(preco.id, { erro: e instanceof GatewayError ? e.code : "unknown" });
        throw e;
      }
    }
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
