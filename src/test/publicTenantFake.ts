/**
 * Substituto de `dbUnscoped()` para as suítes das rotas PÚBLICAS da Captação (resolver de tenant do middleware publicTenant):
 * só responde as buscas mínimas da resolução da empresa (slug, token do agendamento, código curto do convite), sempre para a empresa Padrão
 * (id 1, slug `padrao`) — separado do mock de `db()` para não consumir os `mockResolvedValueOnce` dos testes.
 * Uso: vi.mock(".../platform/db/prisma.ts", async () => ({ db: () => prismaMock, dbUnscoped: (await import("<rel>/test/publicTenantFake.ts")).dbUnscopedFake }))
 */
import { vi } from "vitest";

export const PUBLIC_EMPRESA_SLUG = "padrao";
const recurso = { empresaOperadoraId: 1, empresaOperadora: { isActive: true, slug: PUBLIC_EMPRESA_SLUG } };

const unscoped = {
  empresaOperadora: { findFirst: vi.fn(async ({ where }: { where: { slug: string } }) => (where.slug === PUBLIC_EMPRESA_SLUG ? { id: 1 } : null)) },
  captacaoAgendamento: { findUnique: vi.fn(async () => recurso) },
  captacaoCampanha: { findUnique: vi.fn(async () => recurso) },
};

export const dbUnscopedFake = () => unscoped;
export const unscopedFake = unscoped;
