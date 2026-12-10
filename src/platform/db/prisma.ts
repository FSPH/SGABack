import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { createTenantQueryHandler } from "../tenant/tenantExtension.ts";

const { Pool } = pg;

let prisma: PrismaClient | null = null;
let pool: any = null;
let scoped: { base: PrismaClient; client: PrismaClient } | null = null;

export function getPrisma(databaseUrl?: string) {
  const url = databaseUrl || process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not defined");
  }

  // If prisma already exists and url hasn't changed, return it
  if (prisma) return prisma;
  
  pool = new Pool({ connectionString: url });
  const adapter = new PrismaPg(pool);

  prisma = new PrismaClient({
    adapter,
  });

  return prisma;
}

/**
 * Client do Prisma com isolamento por empresa (fail-closed): nos models de SCOPED_MODELS (tenantScope.ts) toda operação é
 * filtrada/gravada com a empresa do contexto (AsyncLocalStorage) e LANÇA sem contexto. Os demais models passam direto. A
 * extensão também vale dentro de `$transaction`. Tipado como PrismaClient (assinatura e Prisma.TransactionClient inalterados).
 */
export function db(): PrismaClient {
  const base = getPrisma(process.env.DATABASE_URL);
  if (scoped?.base !== base) {
    const client = base.$extends({
      name: "tenant-scope",
      query: { $allModels: { $allOperations: createTenantQueryHandler() } },
    }) as unknown as PrismaClient;
    scoped = { base, client };
  }
  return scoped.client;
}

/**
 * Client SEM filtro de tenant. Só para identidade (login/refresh), resolvers públicos, infra (platform/tenant|db) e scripts —
 * qualquer outro uso é falha de isolamento. Um uso novo precisa de revisão explícita.
 */
export function dbUnscoped(): PrismaClient {
  return getPrisma(process.env.DATABASE_URL);
}
