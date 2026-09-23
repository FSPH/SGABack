import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import authMiddleware from "./authMiddleware.ts";

function buildApp() {
  const app = new Hono();
  app.post("/api/operator/rooms/:id/heartbeat", authMiddleware, (c) => c.json({ success: true }));
  app.post("/api/operator/rooms/:id/claim", authMiddleware, (c) => c.json({ success: true }));
  app.get("/api/operator/rooms/:id/claim", authMiddleware, (c) => c.json({ success: true }));
  return app;
}

function validationResponse() {
  return new Response(JSON.stringify({ user: { id: 1 } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function flushMicrotasks() {
  // A auditoria é disparada com `void fetch(...)` (fire-and-forget); dá tempo
  // para a promise ser iniciada antes de inspecionarmos os mocks.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

describe("authMiddleware — auditoria (POST barramento)", () => {
  const originalUrl = process.env.URL_AUTH_BARRAMENTO;

  beforeEach(() => {
    process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  });

  afterEach(() => {
    process.env.URL_AUTH_BARRAMENTO = originalUrl;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("NÃO envia auditoria para POST /rooms/:id/heartbeat", async () => {
    const fetchMock = vi.fn().mockResolvedValue(validationResponse());
    vi.stubGlobal("fetch", fetchMock);

    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/heartbeat", {
      method: "POST",
      headers: { cookie: "auth_token=real-token" },
    });

    expect(res.status).toBe(200);
    await flushMicrotasks();

    // Só a chamada de validação (GET /auth/validar); nenhuma de auditoria.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://barramento.local/auth/validar",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("envia auditoria para POST /rooms/:id/claim", async () => {
    const fetchMock = vi.fn().mockResolvedValue(validationResponse());
    vi.stubGlobal("fetch", fetchMock);

    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=real-token", "content-type": "application/json" },
      body: JSON.stringify({ user_id: 1 }),
    });

    expect(res.status).toBe(200);
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://barramento.local/auth/auditoria/confirmar",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("não audita GET, mesmo em rota não excluída", async () => {
    const fetchMock = vi.fn().mockResolvedValue(validationResponse());
    vi.stubGlobal("fetch", fetchMock);

    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "GET",
      headers: { cookie: "auth_token=real-token" },
    });

    expect(res.status).toBe(200);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("401 quando não há cookie/token", async () => {
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("503 quando URL_AUTH_BARRAMENTO não está configurada", async () => {
    delete process.env.URL_AUTH_BARRAMENTO;
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=real-token" },
    });
    expect(res.status).toBe(503);
  });

  it("repassa o status de erro do barramento quando a validação falha", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "Token expirado" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=real-token" },
    });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.message).toBe("Token expirado");
  });

  it("503 quando a chamada ao barramento falha (erro de rede)", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchMock);

    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=real-token" },
    });

    expect(res.status).toBe(503);
  });
});
