import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { AuthUnavailableError, type AuthContext } from "./authPort.ts";
import { hasPermission, requireAllPermissions, requireAnyOfSets, requireAnyPermission, requirePermission } from "./requirePermission.ts";

const ctx = (over: Partial<AuthContext> = {}): AuthContext => ({
  userId: 5,
  empresaId: 1,
  permissions: new Set(["a.b"]),
  isSuperAdmin: false,
  displayName: "u",
  source: "local",
  ...over,
});

function app(guard: ReturnType<typeof requirePermission>, auth?: AuthContext) {
  const a = new Hono<any>();
  a.use(async (c, next) => {
    if (auth) c.set("auth", auth);
    await next();
  });
  a.use(guard);
  a.get("/x", (c) => c.json({ ok: true }));
  return a;
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("requirePermission", () => {
  it("200 quando a permissão está no contexto", async () => {
    expect((await app(requirePermission("a.b"), ctx()).request("/x")).status).toBe(200);
  });

  it("401 sem AuthContext", async () => {
    const res = await app(requirePermission("a.b")).request("/x");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "No token provided", message: "No token provided" });
  });

  it("403 sem a permissão (e loga sem PII)", async () => {
    const res = await app(requirePermission("x.y"), ctx()).request("/x");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Sem permissão para esta operação", message: "Sem permissão para esta operação" });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("user=5"));
  });

  it("super-admin não tem atalho: precisa ter a permissão", async () => {
    const res = await app(requirePermission("x.y"), ctx({ isSuperAdmin: true })).request("/x");
    expect(res.status).toBe(403);
  });

  it("usa loadPermissions (sob demanda) quando o provider o expõe", async () => {
    const loadPermissions = vi.fn().mockResolvedValue(new Set(["x.y"]));
    const res = await app(requirePermission("x.y"), ctx({ permissions: new Set(), loadPermissions })).request("/x");
    expect(res.status).toBe(200);
    expect(loadPermissions).toHaveBeenCalledTimes(1);
  });

  it("503 quando a fonte de permissões está indisponível (nem nega nem libera)", async () => {
    const loadPermissions = vi.fn().mockRejectedValue(new AuthUnavailableError("fora"));
    const res = await app(requirePermission("x.y"), ctx({ loadPermissions })).request("/x");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Serviço de autenticação indisponível.", message: "Serviço de autenticação indisponível." });
  });

  it("erro inesperado do loader propaga (não vira 403)", async () => {
    const loadPermissions = vi.fn().mockRejectedValue(new Error("bug"));
    const res = await app(requirePermission("x.y"), ctx({ loadPermissions })).request("/x");
    expect(res.status).toBe(500);
  });

  it("userId nulo é logado como '?'", async () => {
    await app(requirePermission("x.y"), ctx({ userId: null })).request("/x");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("user=?"));
  });
});

describe("requireAnyPermission / requireAllPermissions", () => {
  it("any: basta uma", async () => {
    expect((await app(requireAnyPermission("x.y", "a.b"), ctx()).request("/x")).status).toBe(200);
    expect((await app(requireAnyPermission("x.y", "z.w"), ctx()).request("/x")).status).toBe(403);
  });

  it("all: exige todas", async () => {
    const both = ctx({ permissions: new Set(["a.b", "c.d"]) });
    expect((await app(requireAllPermissions("a.b", "c.d"), both).request("/x")).status).toBe(200);
    expect((await app(requireAllPermissions("a.b", "c.d"), ctx()).request("/x")).status).toBe(403);
  });

  it("lista vazia é erro de programação (não libera tudo)", () => {
    expect(() => requireAnyPermission()).toThrow();
    expect(() => requireAllPermissions()).toThrow();
  });
});

describe("requireAnyOfSets", () => {
  const guard = requireAnyOfSets(["own.ler"], ["app", "ref"]);

  it("passa pela alternativa específica OU pela combinação completa; recusa combinação parcial", async () => {
    expect((await app(guard, ctx({ permissions: new Set(["own.ler"]) })).request("/x")).status).toBe(200);
    expect((await app(guard, ctx({ permissions: new Set(["app", "ref"]) })).request("/x")).status).toBe(200);
    expect((await app(guard, ctx({ permissions: new Set(["ref"]) })).request("/x")).status).toBe(403);
  });

  it("401 sem contexto e 503 com a fonte de permissões fora; erro inesperado sobe", async () => {
    expect((await app(guard).request("/x")).status).toBe(401);
    const down = vi.fn().mockRejectedValue(new AuthUnavailableError("fora"));
    expect((await app(guard, ctx({ permissions: new Set(), loadPermissions: down })).request("/x")).status).toBe(503);
    const boom = vi.fn().mockRejectedValue(new Error("boom"));
    expect((await app(guard, ctx({ permissions: new Set(), loadPermissions: boom })).request("/x")).status).toBe(500);
  });

  it("exige alternativas não vazias", () => {
    expect(() => requireAnyOfSets()).toThrow();
    expect(() => requireAnyOfSets([])).toThrow();
  });
});

describe("hasPermission", () => {
  const probe = (auth?: AuthContext) => {
    const a = new Hono<any>();
    a.use(async (c, next) => { if (auth) c.set("auth", auth); await next(); });
    a.get("/x", async (c) => c.json({ ok: await hasPermission(c, "a.b") }));
    return a;
  };

  it("true com a permissão; false sem ela, sem contexto ou com a fonte fora (fail-closed)", async () => {
    expect(await (await probe(ctx()).request("/x")).json()).toEqual({ ok: true });
    expect(await (await probe(ctx({ permissions: new Set() })).request("/x")).json()).toEqual({ ok: false });
    expect(await (await probe().request("/x")).json()).toEqual({ ok: false });
    const down = vi.fn().mockRejectedValue(new AuthUnavailableError("fora"));
    expect(await (await probe(ctx({ permissions: new Set(), loadPermissions: down })).request("/x")).json()).toEqual({ ok: false });
  });
});
