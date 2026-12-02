import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

const { Pool } = pg;

let prisma: PrismaClient | null = null;
let pool: any = null;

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
 * Helper to get Prisma client using DATABASE_URL from process.env
 * Useful for Node.js environment.
 */
export function db() {
  return getPrisma(process.env.DATABASE_URL);
}
