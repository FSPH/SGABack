/**
 * Acesso ao Prisma da cobrança. ÚNICO ponto do módulo que obtém o client sem filtro de tenant (dbUnscoped): as tabelas billing_* são GLOBAIS
 * da plataforma (TENANT_SCOPE: global) e quem as usa (super-admin, webhook do Stripe, jobs) não tem empresa no contexto. Quando uma consulta
 * é de UMA empresa, o empresaId é EXPLÍCITO no repositório. A allowlist de dbUnscoped (architecture.test.ts) restringe este diretório.
 */
import type { Prisma } from "@prisma/client";
import { dbUnscoped } from "../../../platform/db/prisma.ts";

export type Db = Prisma.TransactionClient;

export const rootDb = () => dbUnscoped();

export function isPrismaCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}
