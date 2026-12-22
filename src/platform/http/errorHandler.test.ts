import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "./errorHandler.ts";
import { redactSensitive, redactedPrint, safeErrorCode } from "./logRedact.ts";
import { ClientError, NotFoundError } from "./clientError.ts";
import { TenantContextError } from "../tenant/tenantContext.ts";

const TOKEN = "A".repeat(43);
let errorSpy: ReturnType<typeof vi.spyOn>;
const savedEnv = process.env.NODE_ENV;

function appThrowing(err: Error) {
  const app = new Hono();
  app.all("*", () => {
    throw err;
  });
  app.onError(errorHandler);
  return app;
}

const prismaError = () =>
  Object.assign(new Error("Invalid `prisma.captacaoAgendamento.create()` invocation: donorEmail: \"maria@example.com\""), {
    name: "PrismaClientKnownRequestError",
    code: "P2002",
    meta: { target: ["donor_email"] },
  });

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env.NODE_ENV = savedEnv;
  vi.restoreAllMocks();
});

describe("errorHandler: erros do cliente (multi-tenant)", () => {
  it("ClientError vira 4xx com code; NotFoundError é 404 NOT_FOUND", async () => {
    const ref = await appThrowing(new ClientError("Unidade não encontrada", 422, "INVALID_REFERENCE")).request("/api/admin/rooms", { method: "POST" });
    expect(ref.status).toBe(422);
    expect(await ref.json()).toEqual({ success: false, error: "Unidade não encontrada", code: "INVALID_REFERENCE" });
    const nf = await appThrowing(new NotFoundError()).request("/api/admin/units/9", { method: "DELETE" });
    expect(nf.status).toBe(404);
    expect(await nf.json()).toEqual({ success: false, error: "Registro não encontrado", code: "NOT_FOUND" });
  });

  it("Prisma P2025 (registro inexistente ou de outra empresa) vira 404, sem vazar a mensagem do Prisma", async () => {
    const err = Object.assign(new Error("Invalid `prisma.unit.update()` invocation: empresaOperadoraId 2"), { code: "P2025" });
    const res = await appThrowing(err).request("/api/admin/units/9", { method: "PUT" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: "Registro não encontrado", code: "NOT_FOUND" });
  });
});

describe("errorHandler", () => {
  it("rotas da captação: resposta genérica e log só com nome/código Prisma e path redigido", async () => {
    const res = await appThrowing(prismaError()).request(`/api/public/captacao/agendamentos/${TOKEN}/cancelar?x=1`, { method: "POST" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Erro interno do servidor", code: "INTERNAL_ERROR" });
    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("PrismaClientKnownRequestError P2002");
    expect(logged).toContain("/agendamentos/[redacted]/cancelar");
    expect(logged).not.toMatch(/maria@example.com|donor_email|x=1/);
    expect(logged).not.toContain(TOKEN);
  });

  it("admin da captação: erro comum loga só o nome", async () => {
    await appThrowing(new TypeError("valor sensível 123.456.789-09")).request("/api/admin/captacao/agendamentos/1");
    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("123.456.789-09");
  });

  it("rotas de identidade (credenciais): erro do Prisma não vaza hash/e-mail no log nem na resposta", async () => {
    const err = Object.assign(new Error("Invalid `prisma.user.create()`: passwordHash: \"$argon2id$v=19$segredo\" email: \"ana@acme.com\""), { name: "PrismaClientKnownRequestError", code: "P2002" });
    for (const path of ["/api/auth/login", "/api/auth/trocar-senha", "/api/platform/empresas", "/api/platform/auth/login", "/api/admin/usuarios", "/api/admin/usuarios/3/redefinir-senha", "/api/admin/roles/2", "/api/admin/permissoes", "/api/admin/auditoria"]) {
      errorSpy.mockClear();
      const res = await appThrowing(err).request(path, { method: "POST" });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ success: false, error: "Erro interno do servidor", code: "INTERNAL_ERROR" });
      const logged = errorSpy.mock.calls.flat().join(" ");
      expect(logged).toContain("PrismaClientKnownRequestError P2002");
      expect(logged).not.toMatch(/argon2|segredo|ana@acme.com/);
    }
    // outras rotas /api/admin e prefixos parecidos continuam no comportamento padrão
    process.env.NODE_ENV = "development";
    for (const path of ["/api/admin/units", "/api/authx/login", "/api/admin/usuariosX"]) {
      expect((await (await appThrowing(new Error("boom")).request(path)).json()).error).toBe("boom");
    }
  });

  it("webhooks (/api/webhooks/...): resposta genérica, log só com o nome e sem a querystring (segredo em ?token=)", async () => {
    for (const path of ["/api/webhooks/evolution?token=segredo-xyz", "/api/webhooks/stripe?token=segredo-xyz"]) {
      errorSpy.mockClear();
      const res = await appThrowing(new Error("falhou para 557999998888")).request(path, { method: "POST" });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ success: false, error: "Erro interno do servidor", code: "INTERNAL_ERROR" });
      const logged = errorSpy.mock.calls.flat().join(" ");
      expect(logged).toContain("Error");
      expect(logged).not.toMatch(/segredo-xyz|token=|557999998888/);
    }
    process.env.NODE_ENV = "development";
    expect((await (await appThrowing(new Error("boom")).request("/api/webhooksX")).json()).error).toBe("boom");
  });

  it("ramo genérico também redige a URL (token de rota sensível que escape do SENSITIVE_PATH_RE)", async () => {
    process.env.NODE_ENV = "development";
    await appThrowing(new Error("boom")).request("/api/outra?busca=maria@example.com");
    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("busca=[redacted]");
    expect(logged).not.toContain("maria@example.com");
  });

  it("demais rotas mantêm o comportamento: mensagem fora de produção, genérica em produção", async () => {
    process.env.NODE_ENV = "development";
    const dev = await appThrowing(new Error("boom")).request("/api/tickets/1");
    expect(await dev.json()).toEqual({ success: false, error: "boom" });
    process.env.NODE_ENV = "production";
    const prod = await appThrowing(new Error("boom")).request("/api/tickets/1");
    expect(await prod.json()).toEqual({ success: false, error: "Erro interno do servidor" });
    // Path parecido mas fora do módulo não é tratado como sensível
    process.env.NODE_ENV = "development";
    const other = await appThrowing(new Error("boom")).request("/api/public/captacaoX");
    expect((await other.json()).error).toBe("boom");
  });
});

describe("logRedact", () => {
  it("redige o token do doador no path público e preserva o resto", () => {
    expect(redactSensitive(`<-- GET /api/public/captacao/agendamentos/${TOKEN}`)).toBe(
      "<-- GET /api/public/captacao/agendamentos/[redacted]",
    );
    expect(redactSensitive(`--> POST /api/public/captacao/agendamentos/${TOKEN}/cancelar 200 3ms`)).toBe(
      "--> POST /api/public/captacao/agendamentos/[redacted]/cancelar 200 3ms",
    );
    expect(redactSensitive("GET /api/admin/captacao/agendamentos/12")).toBe("GET /api/admin/captacao/agendamentos/12");
  });

  it("redige o código curto do convite e o token do convite na query ?c= (qualquer rota pública da Captação)", () => {
    expect(redactSensitive("<-- GET /api/public/captacao/convite-curto/ABCDEFGH")).toBe("<-- GET /api/public/captacao/convite-curto/[redacted]");
    expect(redactSensitive("--> GET /api/public/captacao/convite-curto/ABCDEFGH?x=1 404 2ms")).toBe(
      "--> GET /api/public/captacao/convite-curto/[redacted]?x=1 404 2ms",
    );
    expect(redactSensitive(`<-- GET /api/public/captacao/convite/camp-1?c=${TOKEN}`)).toBe("<-- GET /api/public/captacao/convite/camp-1?c=[redacted]");
    expect(redactSensitive(`<-- GET /api/public/captacao/agendas/a1/disponibilidade?from=2026-12-01&c=${TOKEN}&to=2026-12-09`)).toBe(
      "<-- GET /api/public/captacao/agendas/a1/disponibilidade?from=2026-12-01&c=[redacted]&to=2026-12-09",
    );
    // não toca outros parâmetros chamados c* nem rotas fora do módulo
    expect(redactSensitive("GET /api/public/captacao/agendas?cursor=abc")).toBe("GET /api/public/captacao/agendas?cursor=abc");
    expect(redactSensitive("GET /api/other?c=keep")).toBe("GET /api/other?c=keep");
  });

  it("redactedPrint aplica a redação antes do console.log", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    redactedPrint(`<-- GET /api/public/captacao/agendamentos/${TOKEN}`, `x /api/public/captacao/agendamentos/${TOKEN}`);
    expect(logSpy.mock.calls[0].join(" ")).not.toContain(TOKEN);
  });

  it("safeErrorCode: só código em formato de constante + responseCode; nunca a mensagem", () => {
    expect(safeErrorCode(Object.assign(new Error("maria@example.com"), { code: "EAUTH", responseCode: 535 }))).toBe("EAUTH 535");
    expect(safeErrorCode(Object.assign(new Error("x"), { code: "P2002" }))).toBe("P2002");
    expect(safeErrorCode(Object.assign(new Error("x"), { code: "maria@example.com" }))).toBe("ERROR");
    expect(safeErrorCode(Object.assign(new Error("x"), { responseCode: "550 maria@" }))).toBe("ERROR");
    expect(safeErrorCode(new Error("maria@example.com"), "SEND_ERROR")).toBe("SEND_ERROR");
    expect(safeErrorCode(null)).toBe("ERROR");
  });
});

describe("errorHandler: TenantContextError (rota de negócio sem empresa)", () => {
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("autenticado (super-admin sem tenant): 403 genérico, sem vazar a mensagem", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set("auth", { userId: 1 });
      await next();
    });
    app.all("*", () => {
      throw new TenantContextError("detalhe interno do contexto");
    });
    app.onError(errorHandler);
    const res = await app.request("/api/admin/units");
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ success: false, error: "Acesso negado", code: "FORBIDDEN" });
    expect(text).not.toContain("detalhe interno");
  });

  it("sem autenticação: 401 genérico", async () => {
    const res = await appThrowing(new TenantContextError()).request("/api/tickets");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: "Não autenticado", code: "UNAUTHENTICATED" });
  });
});
