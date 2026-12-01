/** Código Prisma do erro conhecido (P2002 unique, P2003 FK, P2025 not found), ou undefined. */
export function prismaCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^P\d{4}$/.test(code) ? code : undefined;
}
