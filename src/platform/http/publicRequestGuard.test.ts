import { describe, it, expect, afterEach } from "vitest";
import { Hono } from "hono";
import { publicPostGuard } from "./publicRequestGuard.ts";

const app = new Hono();
app.post("/x", publicPostGuard, (c) => c.json({ ok: true }));
const post = (headers: Record<string, string>) => app.request("/x", { method: "POST", headers, body: "{}" });
const JSON_TYPE = { "content-type": "application/json" };

afterEach(() => {
  delete process.env.CAPTACAO_PUBLIC_ORIGINS;
  process.env.NODE_ENV = "test";
});

describe("publicPostGuard", () => {
  it("Origin é conferida antes do Content-Type (403 vence 415)", async () => {
    process.env.CAPTACAO_PUBLIC_ORIGINS = "https://site.example";
    const res = await post({ origin: "https://evil.example", "content-type": "text/plain" });
    expect(res.status).toBe(403);
  });

  it("sem CAPTACAO_PUBLIC_ORIGINS: fora de produção qualquer Origin (dev local); em produção nenhuma", async () => {
    expect((await post({ ...JSON_TYPE, origin: "http://localhost:5173" })).status).toBe(200);
    process.env.NODE_ENV = "production";
    expect((await post({ ...JSON_TYPE, origin: "http://localhost:5173" })).status).toBe(403);
    // Sem Origin (cliente fora do navegador) segue para o rate limit
    expect((await post(JSON_TYPE)).status).toBe(200);
  });
});
