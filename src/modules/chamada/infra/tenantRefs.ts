import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { ClientError, NotFoundError } from "../../../platform/http/clientError.ts";

/**
 * Referências (ids vindos do corpo) a registros da MESMA empresa. As FKs do banco são simples (id), então um id de outra empresa
 * seria aceito pelo Postgres: a garantia é esta checagem, feita por `db()` (escopado: só enxerga a empresa do contexto). Id de outra
 * empresa e id inexistente são indistinguíveis => 422 INVALID_REFERENCE (nunca revela que o registro existe em outra empresa).
 */
export type RefKind = "unit" | "service" | "room" | "totem" | "workflow";

const LABEL: Record<RefKind, string> = { unit: "unidade", service: "serviço", room: "sala", totem: "totem", workflow: "fluxo" };

export class InvalidReferenceError extends ClientError {
  constructor(readonly kind: RefKind) {
    super(`Referência inválida: ${LABEL[kind]} não encontrado(a)`, 422, "INVALID_REFERENCE");
    this.name = "InvalidReferenceError";
  }
}

export type TenantRefs = Partial<Record<RefKind, ReadonlyArray<number | null | undefined>>>;

/** Todos os ids informados (ignora null/undefined; sem repetição) existem na empresa do contexto; senão InvalidReferenceError. */
export async function assertTenantRefs(refs: TenantRefs, client: Prisma.TransactionClient = db()): Promise<void> {
  for (const kind of Object.keys(refs) as RefKind[]) {
    const given = (refs[kind] ?? []).filter((id) => id !== null && id !== undefined);
    // Tipo/valor inesperado (string, 0, negativo, fracionário) nunca passa: não chega a virar FK.
    if (given.some((id) => typeof id !== "number" || !Number.isInteger(id) || id <= 0)) throw new InvalidReferenceError(kind);
    const ids = [...new Set(given as number[])];
    if (ids.length === 0) continue;
    const delegate = client[kind] as unknown as { count: (args: { where: { id: { in: number[] } } }) => Promise<number> };
    const found = await delegate.count({ where: { id: { in: ids } } });
    if (found !== ids.length) throw new InvalidReferenceError(kind);
  }
}

/** Recurso do CAMINHO da rota (ex.: /rooms/:id/services): precisa ser da empresa do contexto; senão 404 (igual a inexistente). */
export async function requireInTenant(kind: RefKind, id: number, client: Prisma.TransactionClient = db()): Promise<void> {
  const delegate = client[kind] as unknown as { count: (args: { where: { id: number } }) => Promise<number> };
  if ((await delegate.count({ where: { id } })) !== 1) throw new NotFoundError(`${LABEL[kind][0].toUpperCase()}${LABEL[kind].slice(1)} não encontrado(a)`);
}
