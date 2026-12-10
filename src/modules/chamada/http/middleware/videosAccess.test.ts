import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const panelFind = vi.fn();
vi.mock("../../../../platform/db/prisma.ts", () => ({
  dbUnscoped: () => ({ displaySettings: { findUnique: panelFind } }),
}));

import { registerAccessGate, resetAccessGate } from "../../../../platform/billing/accessGate.ts";
const { videosAccess } = await import("./videosAccess.ts");

const app = new Hono();
app.use("/videos/*", videosAccess);
app.get("/videos/*", (c) => c.text("arquivo"));

const owned = (empresaOperadoraId: number, isActive = true) => ({ empresaOperadoraId, empresaOperadora: { isActive } });

beforeEach(() => panelFind.mockReset());

describe("videosAccess (/videos/* público com namespace por empresa)", () => {
  it("painel da empresa da URL: passa", async () => {
    panelFind.mockResolvedValue(owned(2));
    const r = await app.request("/videos/2/Painel_7/a.mp4");
    expect(r.status).toBe(200);
    expect(panelFind.mock.calls[0][0].where).toEqual({ id: 7 });
  });

  it("empresa da URL diferente da dona do painel: 404", async () => {
    panelFind.mockResolvedValue(owned(2));
    expect((await app.request("/videos/3/Painel_7/a.mp4")).status).toBe(404);
  });

  it("painel inexistente ou empresa inativa: 404", async () => {
    panelFind.mockResolvedValue(null);
    expect((await app.request("/videos/2/Painel_7/a.mp4")).status).toBe(404);
    panelFind.mockResolvedValue(owned(2, false));
    expect((await app.request("/videos/2/Painel_7/a.mp4")).status).toBe(404);
  });

  it("formato legado: passa para painel existente", async () => {
    panelFind.mockResolvedValue(owned(1));
    expect((await app.request("/videos/Painel_7/a.mp4")).status).toBe(200);
  });

  it.each(["/videos/2/Painel_7/..", "/videos/2/Painel_7/%2e%2e", "/videos/solto.mp4", "/videos/2/Painel_7/x/y.mp4", "/videos/2/Painel_7/.env"])(
    "caminho fora do formato (%s): 404 sem consultar o banco",
    async (p) => {
      expect((await app.request(p)).status).toBe(404);
      expect(panelFind).not.toHaveBeenCalled();
    },
  );
});

describe("videosAccess: gate de cobrança", () => {
  afterEach(() => resetAccessGate());

  it("empresa bloqueada para publico => 402 (vídeo não é servido)", async () => {
    panelFind.mockResolvedValue(owned(2));
    registerAccessGate({ check: async () => ({ allowed: false, state: "CORTADA", code: "BILLING_SUSPENDED", message: "x" }) });
    const r = await app.request("/videos/2/Painel_7/a.mp4");
    expect(r.status).toBe(402);
    expect(r.headers.get("x-billing-state")).toBe("CORTADA");
  });
});
