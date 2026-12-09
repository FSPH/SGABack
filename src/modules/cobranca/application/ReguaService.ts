import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { cobrancaError } from "../domain/errors.ts";
import { REGUA_PADRAO, ReguaInvalidaError, validarRegua, type Regua } from "../domain/regua.ts";
import { exigirMotivo } from "./motivo.ts";
import type { UnitOfWork } from "./ports.ts";

/** Régua GLOBAL de inadimplência (somente super-admin; o guard está no http). Override por empresa: fatia seguinte (resolverRegua no domínio). */
export class ReguaService {
  constructor(private readonly uow: UnitOfWork) {}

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
