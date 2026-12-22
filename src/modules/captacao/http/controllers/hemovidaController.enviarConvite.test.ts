import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { createRateLimiter } from "../../../../platform/http/rateLimit.ts";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";
import { CaptacaoError } from "../../application/captacaoErrors.ts";

const { createHemovidaDoadoresController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;
const enviarConvite = vi.fn();
let auth: Partial<AuthContext> = {};

function makeApp(limiterMax = 100) {
  const ctl = createHemovidaDoadoresController({
    listar: vi.fn(), status: { status: vi.fn(), frescor: vi.fn() }, sync: { iniciar: vi.fn(), sincronizar: vi.fn() },
    previa: vi.fn(), syncLimiter: createRateLimiter({ windowMs: 60_000, max: 100 }),
    enviarConvite, conviteLimiter: createRateLimiter({ windowMs: 60_000, max: limiterMax }),
  } as never);
  const a = new Hono();
  a.onError(errorHandler);
  a.use("*", async (c, next) => {
    c.set("auth" as never, { empresaId: EMPRESA_ID, userId: 42, source: "local", ...auth } as never);
    await next();
  });
  a.post("/donors/:id/convite", ctl.enviarConvite);
  return a;
}

beforeEach(() => {
  auth = {};
  enviarConvite.mockReset();
});

describe("POST /donors/:id/convite", () => {
  it("chama o caso de uso com empresa/registro/mensagem e responde ok", async () => {
    enviarConvite.mockResolvedValue(undefined);
    const app = makeApp();
    const res = await app.request("/donors/123/convite", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mensagem: "Olá!" }),
    });
    expect(res.status).toBe(200);
    expect(enviarConvite).toHaveBeenCalledWith(EMPRESA_ID, "123", "Olá!");
  });

  it("mensagem vazia => 400 (zod)", async () => {
    const app = makeApp();
    const res = await app.request("/donors/123/convite", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mensagem: "" }),
    });
    expect(res.status).toBe(400);
    expect(enviarConvite).not.toHaveBeenCalled();
  });

  it("campo extra no corpo => 400 (schema strict)", async () => {
    const app = makeApp();
    const res = await app.request("/donors/123/convite", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mensagem: "oi", telefone: "123" }),
    });
    expect(res.status).toBe(400);
    expect(enviarConvite).not.toHaveBeenCalled();
  });

  it("propaga o erro do caso de uso (ex.: 409 CONTATO_BLOQUEADO)", async () => {
    enviarConvite.mockRejectedValue(new CaptacaoError(409, "CONTATO_BLOQUEADO", "parou"));
    const app = makeApp();
    const res = await app.request("/donors/123/convite", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mensagem: "oi" }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONTATO_BLOQUEADO");
  });

  it("freio por usuário: 429 com Retry-After quando o limite é excedido", async () => {
    enviarConvite.mockResolvedValue(undefined);
    const app = makeApp(1);
    const ok = await app.request("/donors/1/convite", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mensagem: "oi" }),
    });
    expect(ok.status).toBe(200);
    const limitado = await app.request("/donors/2/convite", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mensagem: "oi" }),
    });
    expect(limitado.status).toBe(429);
    expect(limitado.headers.get("Retry-After")).toBeTruthy();
    expect(enviarConvite).toHaveBeenCalledTimes(1);
  });
});
