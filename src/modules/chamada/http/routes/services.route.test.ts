import { describe, it, expect, vi, beforeEach } from "vitest";

const listAll = vi.fn((c: any) => c.json([{ id: 1 }]));
const unscoped = { totem: { findUnique: vi.fn() }, unit: { findUnique: vi.fn() } };
vi.mock("../controllers/ServiceController.ts", () => ({ ServiceController: { listAll: (c: any) => listAll(c) } }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => ({}), dbUnscoped: () => unscoped }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware,
}));

const { default: services } = await import("./services.ts");
const { currentEmpresaId } = await import("../../../../platform/tenant/tenantContext.ts");

const get = (path: string, perms?: string[]) =>
  services.request(path, { headers: perms ? { "x-perms": perms.join(","), "x-user": JSON.stringify({ id: 1 }) } : { "x-user": JSON.stringify({ id: 1 }) } });

beforeEach(() => {
  vi.clearAllMocks();
  listAll.mockImplementation((c: any) => c.json([{ id: 1, empresa: currentEmpresaId() }]));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("GET /api/services", () => {
  it("com totem_id (público): a empresa vem do totem, sem login", async () => {
    unscoped.totem.findUnique.mockResolvedValue({ empresaOperadoraId: 7, empresaOperadora: { isActive: true } });
    const res = await get("/?totem_id=3");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: 1, empresa: 7 }]);
  });

  it("com totem_id inexistente => 404 e o controller não roda", async () => {
    unscoped.totem.findUnique.mockResolvedValue(null);
    expect((await get("/?totem_id=3")).status).toBe(404);
    expect(listAll).not.toHaveBeenCalled();
  });

  it("sem identificador (autenticado) e com a permissão de leitura: lista (regressão: next() resolve com o Context, não é negação)", async () => {
    const res = await get("/", ["cadastros.servicos.ler"]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: 1, empresa: 1 }]);
    expect((await get("/", ["app.acessar", "admin.referencias.ler"])).status).toBe(200);
  });

  it("sem identificador e sem permissão: 403 e o controller não roda", async () => {
    const res = await get("/", []);
    expect(res.status).toBe(403);
    expect(listAll).not.toHaveBeenCalled();
  });
});
