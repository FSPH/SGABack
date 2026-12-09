/**
 * Resolução da empresa operadora por identificador PÚBLICO (slug), usada pelas rotas sem login (Chamada e Captação) e pelos scripts.
 * Única busca "sem tenant" compartilhada: lê só `id` (a empresa tem de estar ATIVA). Vive em platform/tenant, onde dbUnscoped é permitido.
 */
import { dbUnscoped } from "../db/prisma.ts";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Empresa ATIVA pelo slug, ou null (slug malformado, inexistente ou empresa inativa: indistinguíveis). */
export async function resolveActiveEmpresaBySlug(slug: string): Promise<number | null> {
  if (!SLUG_RE.test(slug)) return null;
  const row = await dbUnscoped().empresaOperadora.findFirst({ where: { slug, isActive: true }, select: { id: true } });
  return row?.id ?? null;
}
