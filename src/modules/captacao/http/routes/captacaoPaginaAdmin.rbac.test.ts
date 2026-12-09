import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

// Página de agendamento: só gestão (ordem de montagem real). GET/PUT; PUT audita só os NOMES dos campos.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../chamada/infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { createApp } = await import("../../../../app.ts");
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;
function stubBarramento(links: unknown[]) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
    if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
    return json({});
  }));
}
const gestao = [{ id_application: 9, path: "/captacao" }];
const atendimento = [{ id_application: 9, path: "/captacao/atendimento" }];

const body = {
  published: true, title: "Agende seu atendimento", subtitle: "x", headerName: "FSPH", logoUrl: null, servicesMode: "all", serviceIds: [],
  allowSaveData: true, allowRecover: true, allowCancel: false, emptyMessage: "Volte em breve.", receiptMessage: "", embedDomains: ["www.fsph.se.gov.br"], embedEvents: true,
};
const call = (method: string, b?: unknown, token: string | null = TOKEN) =>
  createApp().request("/api/admin/captacao/pagina", {
    method, headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: b === undefined ? undefined : JSON.stringify(b),
  });

beforeEach(() => {
  prismaMock = createPrismaMock();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("/api/admin/captacao/pagina", () => {
  it("sem token => 401; atendimento => 403; gestão lê e grava", async () => {
    stubBarramento(gestao);
    expect((await call("GET", undefined, null)).status).toBe(401);
    stubBarramento(atendimento); clearAdminCache();
    expect((await call("GET")).status).toBe(403);
    expect((await call("PUT", body)).status).toBe(403);
    stubBarramento(gestao); clearAdminCache();
    const res = await call("GET");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ published: true, servicesMode: "all", confirmTtlMinutes: 30 });
  });

  it("PUT inválido => 400 com o campo; válido grava e audita só os nomes dos campos", async () => {
    stubBarramento(gestao);
    const bad = await call("PUT", { ...body, title: "ab" });
    expect(bad.status).toBe(400);
    expect(prismaMock.captacaoPaginaAgendamento.upsert).not.toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ title: "ab" }) }));
    const ok = await call("PUT", body);
    expect(ok.status).toBe(200);
    const saved = prismaMock.captacaoPaginaAgendamento.upsert.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.update?.updatedBy === 7);
    expect(saved.update).toMatchObject({ allowCancel: false, embedDomains: ["www.fsph.se.gov.br"] });
    const logged = prismaMock.captacaoAuditLog.createMany.mock.calls.at(-1)?.[0]?.data ?? [];
    expect(logged[0]).toMatchObject({ action: "UPDATE_BOOKING_PAGE", details: { fields: ["allowCancel", "embedDomains", "emptyMessage", "headerName", "subtitle"] } });
    expect(JSON.stringify(logged)).not.toContain("FSPH");
  });
});
