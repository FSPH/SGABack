import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/**
 * Diretório id -> nome dos operadores (o cadastro de usuários vive no barramento externo).
 * Alimenta o ranking de operadores do analytics. Só guarda o nome: nenhum outro dado pessoal.
 */

const NAME_MAX = 120;

/** Nome gravável: não vazio e diferente do fallback legível `Operador #id`. */
export function recordableName(operatorId: number, name: string | null | undefined): string | null {
  const n = typeof name === "string"
    // eslint-disable-next-line no-control-regex -- remove de propósito caracteres de controle do nome
    ? name.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, NAME_MAX)
    : "";
  if (!n || n === `Operador #${operatorId}`) return null;
  return n;
}

export class OperatorDirectoryModel {
  /** Nome conhecido do operador (best-effort: falha ou ausência => null; nunca lança). */
  static async findName(operatorId: number): Promise<string | null> {
    try {
      const row = await db().operatorDirectory.findUnique({ where: { empresaOperadoraId_operatorId: { empresaOperadoraId: currentEmpresaId(), operatorId } }, select: { name: true } });
      return row?.name ?? null;
    } catch {
      return null;
    }
  }

  /** Nomes conhecidos em lote (1 query). Best-effort: falha ou ausência => entrada faltando; nunca lança. */
  static async findNames(operatorIds: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    const ids = [...new Set(operatorIds)];
    if (ids.length === 0) return out;
    try {
      const rows = await db().operatorDirectory.findMany({
        where: { operatorId: { in: ids } },
        select: { operatorId: true, name: true },
      });
      for (const r of rows) if (r.name) out.set(r.operatorId, r.name);
    } catch {
      // degrada: o chamador usa o fallback legível
    }
    return out;
  }

  /**
   * Best-effort: nunca lança (falha só gera warn, sem o nome) para não quebrar o fluxo de ocupação da sala.
   * Retorna true quando gravou.
   */
  static async remember(operatorId: number, name: string | null | undefined): Promise<boolean> {
    const n = recordableName(operatorId, name);
    if (!n) return false;
    try {
      await db().operatorDirectory.upsert({
        where: { empresaOperadoraId_operatorId: { empresaOperadoraId: currentEmpresaId(), operatorId } },
        create: { empresaOperadoraId: currentEmpresaId(), operatorId, name: n },
        update: { name: n },
      });
      return true;
    } catch (e) {
      console.warn(
        `[OperatorDirectory] falha ao registrar operador ${operatorId}: ${e instanceof Error ? e.name : "erro"}${(e as { code?: string })?.code ? ` (${(e as { code?: string }).code})` : ""}`
      );
      return false;
    }
  }
}
