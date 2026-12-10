import type { AccessDecision, AccessGate, BillingSurface } from "../../../platform/billing/accessGate.ts";
import type { TtlCache } from "../../../platform/cache/TtlCache.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import { decidirAcesso } from "../domain/politicaDeAcesso.ts";
import type { AvaliacaoService } from "./AvaliacaoService.ts";
import type { Clock, UnitOfWork } from "./ports.ts";

/**
 * Implementação do AccessGate da platform. Lê o estado gravado da conta (cache curto por empresa); se a próxima revisão já venceu,
 * reavalia (o tempo passando muda o estado sem job). Nunca nega por erro: se o banco falhar usa o cache vencido; sem cache, lança
 * (o `checkAccess` da platform transforma em "liberado" com log: fail-open).
 */
export class AccessGateService implements AccessGate {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly avaliacao: AvaliacaoService,
    private readonly clock: Clock,
    private readonly cache: TtlCache<EstadoAcesso>,
  ) {}

  invalidar(empresaId: number): void {
    this.cache.deleteOwner(empresaId);
  }

  async check(empresaId: number, surface: BillingSurface): Promise<AccessDecision> {
    return decidirAcesso(await this.estadoDe(empresaId), surface);
  }

  private async estadoDe(empresaId: number): Promise<EstadoAcesso> {
    const key = String(empresaId);
    const hit = this.cache.get(key);
    if (hit) return hit;
    try {
      const estado = await this.carregar(empresaId);
      this.cache.set(key, empresaId, estado);
      return estado;
    } catch (e) {
      const stale = this.cache.getStale(key);
      if (stale === undefined) throw e;
      console.error(`[cobranca] gate sem banco, usando estado em cache vencido empresa=${empresaId}: ${e instanceof Error ? e.message : String(e)}`);
      return stale;
    }
  }

  private async carregar(empresaId: number): Promise<EstadoAcesso> {
    const conta = await this.uow.repos.contas.findByEmpresaId(empresaId);
    if (conta?.exempt) return "ISENTA";
    if (conta && conta.nextReviewAt && conta.nextReviewAt.getTime() > this.clock.now().getTime()) return conta.accessState;
    try {
      return (await this.avaliacao.reavaliar(empresaId, { source: "sistema" })).conta.accessState;
    } catch (e) {
      if (!conta) throw e;
      console.error(`[cobranca] reavaliação falhou, mantendo o estado gravado empresa=${empresaId}: ${e instanceof Error ? e.message : String(e)}`);
      return conta.accessState;
    }
  }
}
