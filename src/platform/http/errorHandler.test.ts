import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "./errorHandler.ts";
import { redactSensitive, redactedPrint, safeErrorCode } from "./logRedact.ts";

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
