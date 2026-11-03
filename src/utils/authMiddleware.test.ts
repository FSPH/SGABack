import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { Buffer } from "buffer";
import authMiddleware, { REDACTED_BODY } from "./authMiddleware.ts";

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

  it("corpo de /api/admin/captacao/* NUNCA vai ao barramento (x-original-body nem auditoria); demais rotas vão", async () => {
    const fetchMock = vi.fn().mockResolvedValue(validationResponse());
    vi.stubGlobal("fetch", fetchMock);
    const app = new Hono();
    app.post("/api/admin/captacao/agendamentos/busca", authMiddleware, (c) => c.json({ items: [] }));
    app.post("/api/admin/captacaox", authMiddleware, (c) => c.json({ ok: true }));
    const decode = (h: Record<string, string>) => Buffer.from(h["x-original-body"], "base64").toString("utf-8");
    const secret = JSON.stringify({ cpf: "52998224725", email: "maria@example.com" });

    const res = await app.request("/api/admin/captacao/agendamentos/busca", {
      method: "POST",
      headers: { cookie: "auth_token=real-token", "content-type": "application/json" },
      body: secret,
    });
    expect(res.status).toBe(200);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const validation = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(decode(validation)).toBe(REDACTED_BODY);
    expect(validation.url_api).toBe("/api/admin/captacao/agendamentos/busca");
    const auditBody = fetchMock.mock.calls[1][1].body as string;
    expect(JSON.parse(auditBody)).toMatchObject({ originalBody: REDACTED_BODY, method: "POST", finalStatus: 200 });
    for (const sent of [decode(validation), auditBody]) {
      expect(sent).not.toContain("52998224725");
      expect(sent).not.toContain("maria@example.com");
    }

    // O padrão é por segmento: /api/admin/captacaox (outra rota) mantém o comportamento antigo
    fetchMock.mockClear();
    await app.request("/api/admin/captacaox", {
      method: "POST",
      headers: { cookie: "auth_token=real-token", "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    });
    await flushMicrotasks();
    expect(decode(fetchMock.mock.calls[0][1].headers as Record<string, string>)).toBe('{"a":1}');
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

describe("authMiddleware — bypass test-token", () => {
  beforeEach(() => {
    process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("vitest executa com NODE_ENV=test e o bypass funciona sem chamar o barramento", async () => {
    expect(process.env.NODE_ENV).toBe("test");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await buildApp().request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=test-token" },
    });

    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fora de NODE_ENV=test o test-token NÃO é bypass: é validado no barramento", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "Token inválido" }), { status: 401 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await buildApp().request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=test-token" },
    });

    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("authMiddleware — validações de entrada", () => {
  beforeEach(() => {
    process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("401 para token com caracteres inválidos (sem chamar o barramento)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await buildApp().request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { authorization: "Bearer abc;evil=1" },
    });
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413 quando content-length > 1MB (não-multipart), sem chamar o barramento", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await buildApp().request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { cookie: "auth_token=real-token", "content-length": String(2 * 1024 * 1024) },
    });
    expect(res.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("multipart grande não recebe 413 (já é ignorado na auditoria)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(validationResponse()));
    const res = await buildApp().request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: {
        cookie: "auth_token=real-token",
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(50 * 1024 * 1024),
      },
    });
    expect(res.status).toBe(200);
  });
});
