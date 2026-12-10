import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const upsert = vi.fn(async () => ({}));
vi.mock("../../platform/db/prisma.ts", () => ({ db: () => ({}), dbUnscoped: () => ({ permission: { upsert } }) }));
vi.mock("../chamada/infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const envBackup = { ...process.env };
const SECRET = "s".repeat(40);

beforeEach(() => {
  upsert.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.env = { ...envBackup };
  vi.restoreAllMocks();
});

describe("módulo identidade (composição)", () => {
  it("registra as chaves de identidade no catálogo (plataforma.empresas.gerir é platformOnly)", async () => {
    await import("./index.ts");
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    const mine = listPermissions().filter((p) => p.module === "identidade");
    expect(mine.map((p) => p.key).sort()).toEqual(["auditoria.ler", "papeis.gerir", "papeis.ler", "plataforma.empresas.gerir", "usuarios.gerir", "usuarios.ler"]);
    expect(mine.filter((p) => p.platformOnly).map((p) => p.key)).toEqual(["plataforma.empresas.gerir"]);
  });

  it("expõe os routers montados por app.ts", async () => {
    const { routers } = await import("./index.ts");
    expect(Object.keys(routers).sort()).toEqual(["adminAuditoria", "adminPermissoes", "adminRoles", "adminUsuarios", "auth", "platform"]);
  });

  it("boot em modo barramento (padrão): não exige segredo nem toca o banco", async () => {
    delete process.env.AUTH_MODE;
    delete process.env.AUTH_JWT_SECRET;
    const { bootChecks } = await import("./index.ts");
    await expect(bootChecks()).resolves.toBeUndefined();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("boot em modo local SEM segredo (>= 32 bytes) falha (o processo não sobe)", async () => {
    process.env.AUTH_MODE = "local";
    delete process.env.AUTH_JWT_SECRET;
    const { bootChecks } = await import("./index.ts");
    await expect(bootChecks()).rejects.toThrow(/AUTH_JWT_SECRET/);
    process.env.AUTH_JWT_SECRET = "curto";
    await expect(bootChecks()).rejects.toThrow(/AUTH_JWT_SECRET/);
  });

  it("boot em modo local com segredo: sincroniza o catálogo registrado na tabela permissions", async () => {
    process.env.AUTH_MODE = "local";
    process.env.AUTH_JWT_SECRET = SECRET;
    const { bootChecks } = await import("./index.ts");
    await bootChecks();
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    expect(upsert).toHaveBeenCalledTimes(listPermissions().length);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "usuarios.gerir" } }));
  });

  it("falha ao sincronizar só loga (o login segue)", async () => {
    process.env.AUTH_MODE = "local";
    process.env.AUTH_JWT_SECRET = SECRET;
    upsert.mockRejectedValueOnce(new Error("db fora"));
    const { bootChecks } = await import("./index.ts");
    await expect(bootChecks()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });
});
