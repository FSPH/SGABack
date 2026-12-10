import type { EntitlementPort, Entitlements } from "../../../platform/billing/entitlements.ts";
import type { TtlCache } from "../../../platform/cache/TtlCache.ts";
import { MODULOS_NUCLEO } from "../domain/modulo.ts";
import { statusVigente } from "../domain/assinatura.ts";
import type { PermissionRegistryPort, UnitOfWork } from "./ports.ts";

/**
 * EntitlementPort: o que a empresa contratou. `all: true` (nada é cortado) para empresa isenta, em TRIAL, sem conta ou sem assinatura vigente
 * (o bloqueio dessas fica com o gate, pelo estado). Com assinatura vigente: chaves dos módulos contratados + chaves do Núcleo (nunca cortadas).
 * `version` = billing_contas.entitlements_version (entra na chave do cache de permissões da identidade).
 */
export class EntitlementService implements EntitlementPort {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly registro: PermissionRegistryPort,
    private readonly cache: TtlCache<Entitlements>,
  ) {}

  invalidar(empresaId: number): void {
    this.cache.deleteOwner(empresaId);
  }

  async forEmpresa(empresaId: number): Promise<Entitlements> {
    const key = String(empresaId);
    const hit = this.cache.get(key);
    if (hit) return hit;
    try {
      const ent = await this.carregar(empresaId);
      this.cache.set(key, empresaId, ent);
      return ent;
    } catch (e) {
      const stale = this.cache.getStale(key);
      if (stale === undefined) throw e;
      console.error(`[cobranca] entitlements sem banco, usando cache vencido empresa=${empresaId}: ${e instanceof Error ? e.message : String(e)}`);
      return stale;
    }
  }

  private async carregar(empresaId: number): Promise<Entitlements> {
    const { contas, fatos } = this.uow.repos;
    const conta = await contas.findByEmpresaId(empresaId);
    if (!conta) return { all: true, version: 0, keys: new Set() };
    const livre = { all: true, version: conta.entitlementsVersion, keys: new Set<string>() };
    if (conta.exempt || conta.accessState === "TRIAL") return livre;
    const assinatura = await fatos.assinaturaAtual(conta.id);
    if (!assinatura || !statusVigente(assinatura.status)) return livre;
    const nucleo = this.registro.list().filter((p) => MODULOS_NUCLEO.includes(p.module) && !p.platformOnly).map((p) => p.key);
    return { all: false, version: conta.entitlementsVersion, keys: new Set([...assinatura.chavesContratadas, ...nucleo]) };
  }
}
