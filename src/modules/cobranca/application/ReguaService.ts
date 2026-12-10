import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { cobrancaError } from "../domain/errors.ts";
import { CAMPOS_REGUA, REGUA_PADRAO, ReguaInvalidaError, resolverRegua, validarRegua, type Regua, type ReguaParcial } from "../domain/regua.ts";
import { exigirMotivo } from "./motivo.ts";
import type { UnitOfWork } from "./ports.ts";

/** Régua de inadimplência: GLOBAL e override por empresa (campo a campo; null herda). Somente super-admin (o guard está no http). */
export class ReguaService {
  constructor(
    private readonly uow: UnitOfWork,
    /** Depois de mudar o override: reavalia a empresa e descarta os caches (a composição liga; padrão: nada). */
    private readonly aposMudarOverride: (atorId: number | null, empresaId: number) => Promise<void> = async () => {},
  ) {}

  async obterOverride(empresaId: number): Promise<ReguaParcial | null> {
    await this.exigirConta(empresaId);
    return this.uow.repos.regua.getOverride(empresaId);
  }

  /** Campos ausentes/null herdam do global; o RESULTADO mesclado é validado (422). Devolve a régua efetiva. */
  async definirOverride(atorId: number | null, empresaId: number, input: ReguaParcial & { motivo: string | null }): Promise<{ override: ReguaParcial; efetiva: Regua }> {
    const motivo = exigirMotivo(input.motivo);
    await this.exigirConta(empresaId);
    const override: { -readonly [K in keyof Regua]?: number | null } = {};
    for (const campo of CAMPOS_REGUA) override[campo] = input[campo] ?? null;
    if (CAMPOS_REGUA.every((c) => override[c] === null)) throw cobrancaError.validation("Informe ao menos um campo da régua", "REGUA_OVERRIDE_VAZIO");
    const global = await this.obterGlobal();
    let efetiva: Regua;
    try {
      efetiva = resolverRegua(global, override);
    } catch (e) {
      if (e instanceof ReguaInvalidaError) throw cobrancaError.invalid("INVALID_REGUA", e.message);
      throw e;
    }
    await this.uow.run(async (repos) => {
      const antes = await repos.regua.getOverride(empresaId);
      await repos.regua.saveOverride(empresaId, override, atorId);
      await repos.auditoria.record({ empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.REGUA_OVERRIDE_DEFINIDA, motivo, details: { antes, depois: override } });
    });
    await this.aposMudarOverride(atorId, empresaId);
    return { override, efetiva };
  }

  async removerOverride(atorId: number | null, empresaId: number, motivo: string | null): Promise<void> {
    const m = exigirMotivo(motivo);
    await this.exigirConta(empresaId);
    const removido = await this.uow.run(async (repos) => {
      const antes = await repos.regua.getOverride(empresaId);
      const ok = await repos.regua.deleteOverride(empresaId);
      if (ok) await repos.auditoria.record({ empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.REGUA_OVERRIDE_REMOVIDA, motivo: m, details: { antes } });
      return ok;
    });
    if (!removido) throw cobrancaError.notFound("A empresa não tem override de régua");
    await this.aposMudarOverride(atorId, empresaId);
  }

  private async exigirConta(empresaId: number): Promise<void> {
    if (!(await this.uow.repos.contas.findByEmpresaId(empresaId))) throw cobrancaError.notFound("Empresa sem conta de cobrança");
  }

  /** Régua global; sem linha no banco (migration não aplicada) devolve o padrão. */
  async obterGlobal(): Promise<Regua> {
    return (await this.uow.repos.regua.getGlobal()) ?? REGUA_PADRAO;
  }

  async atualizarGlobal(atorId: number | null, input: Regua & { motivo: string | null }): Promise<Regua> {
    const motivo = exigirMotivo(input.motivo);
    let nova: Regua;
    try {
      nova = validarRegua({
        trialDays: input.trialDays, diasAviso: input.diasAviso, diasRestrita: input.diasRestrita,
        diasSuspensa: input.diasSuspensa, diasCortada: input.diasCortada, staleHours: input.staleHours,
      });
    } catch (e) {
      if (e instanceof ReguaInvalidaError) throw cobrancaError.invalid("INVALID_REGUA", e.message);
      throw e;
    }
    return this.uow.run(async (repos) => {
      const antes = (await repos.regua.getGlobal()) ?? REGUA_PADRAO;
      await repos.regua.saveGlobal(nova, atorId);
      await repos.auditoria.record({
        empresaId: null, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.REGUA_ATUALIZADA, motivo,
        details: { antes, depois: nova },
      });
      return nova;
    });
  }
}
