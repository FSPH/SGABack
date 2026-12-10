/**
 * Acesso ao Prisma da identidade. ÚNICO ponto do módulo que obtém o client sem filtro de tenant (dbUnscoped): login/refresh
 * acontecem antes de existir empresa no contexto, e o super-admin não tem empresa. Por isso TODA query dos repositórios
 * recebe o empresaId EXPLÍCITO. A allowlist de dbUnscoped (architecture.test.ts) restringe este diretório.
 */
import type { Prisma } from "@prisma/client";
import { dbUnscoped } from "../../../platform/db/prisma.ts";

export type Db = Prisma.TransactionClient;

export const rootDb = () => dbUnscoped();

export function isPrismaCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

/** Alvo (campos) de um P2002 (unique violation), quando o driver informa. */
export function uniqueTarget(err: unknown): string {
  const meta = (err as { meta?: { target?: unknown } }).meta;
  const target = meta?.target;
  return Array.isArray(target) ? target.join(",") : typeof target === "string" ? target : "";
}
