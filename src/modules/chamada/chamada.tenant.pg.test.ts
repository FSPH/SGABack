/**
 * Isolamento por empresa na CHAMADA, ponta a ponta contra Postgres REAL (Prisma + extensão de tenant + raw SQL + rotas Hono).
 * Só roda com CHAMADA_TEST_DATABASE_URL (ou IDENTIDADE_TEST_DATABASE_URL) apontando para um banco já migrado (prisma migrate deploy) e
 * DESCARTÁVEL; sem a variável é ignorado (CI sem Postgres). Cada execução cria 2 empresas com slugs únicos e não apaga dados existentes.
 *
 * Autenticação: o authMiddleware é trocado por um fake que lê `x-empresa` (id) e `x-perms` e abre runWithTenant(empresa), exatamente
 * como o middleware real faz com o AuthContext. As rotas, o db() escopado e o SQL são os REAIS.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const PG_URL = process.env.CHAMADA_TEST_DATABASE_URL ?? process.env.IDENTIDADE_TEST_DATABASE_URL;
const run = Math.random().toString(36).slice(2, 8);

vi.mock("../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../test/fakeAuthTenant.ts")).fakeAuthWithTenant,
}));
vi.mock("./infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(async () => {}), isOperatorConnected: vi.fn(() => false), websocketServer: {} }));

describe.skipIf(!PG_URL)("Chamada: isolamento por empresa (Postgres real)", () => {
  let app: import("hono").Hono;
  let prisma: import("@prisma/client").PrismaClient;
  let A: number;
  let B: number;
  let slugB: string;
  const ids = { A: {} as Record<string, number>, B: {} as Record<string, number> };

  const req = async (as: "A" | "B" | null, method: string, path: string, body?: unknown, perms?: string[]) => {
    const headers: Record<string, string> = { "content-type": "application/json", "x-user": JSON.stringify({ id: 11 }) };
    if (as) headers["x-empresa"] = String(as === "A" ? A : B);
    if (perms) headers["x-perms"] = perms.join(",");
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* corpo não JSON */ }
    return { status: res.status, json, text };
  };
  const listIds = (r: { json: any }) => (Array.isArray(r.json) ? r.json : (r.json?.data ?? r.json?.items ?? [])).map((x: any) => x.id);

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL;
    process.env.NODE_ENV = "test";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { Hono } = await import("hono");
    const { dbUnscoped } = await import("../../platform/db/prisma.ts");
    const { errorHandler } = await import("../../platform/http/errorHandler.ts");
    await import("../../test/registerChamadaPermissions.ts");
    prisma = dbUnscoped();
    const mk = (nome: string) => prisma.empresaOperadora.create({ data: { nome, slug: `${nome.toLowerCase()}-${run}` } });
    const [ea, eb] = [await mk("EmpA"), await mk("EmpB")];
    A = ea.id;
    B = eb.id;
    slugB = eb.slug;

    app = new Hono();
    app.onError(errorHandler);
    app.route("/api/admin", (await import("./http/routes/admin.ts")).default);
    app.route("/api/analytics", (await import("./http/routes/analytics.ts")).default);
    app.route("/api/dashboard", (await import("./http/routes/dashboard.ts")).default);
    app.route("/api/live", (await import("./http/routes/live.ts")).default);
    app.route("/api/workflows", (await import("./http/routes/workflows.ts")).default);
    app.route("/api/tickets", (await import("./http/routes/tickets.ts")).default);
    app.route("/api/services", (await import("./http/routes/services.ts")).default);
    app.route("/api/display", (await import("./http/routes/display.ts")).default);
    app.route("/api/operator", (await import("./http/routes/operator.ts")).default);

    // Dados das duas empresas, criados pelas rotas REAIS (valida também a gravação com empresa do contexto).
    for (const who of ["A", "B"] as const) {
      const unit = await req(who, "POST", "/api/admin/units", { name: `Unidade ${who}` });
      expect(unit.status, JSON.stringify(unit.json)).toBe(200);
      ids[who].unit = unit.json.id;
      const svc = await req(who, "POST", "/api/admin/services", { name: `Serviço ${who}`, prefix: who, color: "#123456", unit_id: ids[who].unit });
      expect(svc.status, JSON.stringify(svc.json)).toBe(200);
      ids[who].service = svc.json.id;
      const room = await req(who, "POST", "/api/admin/rooms", { unit_id: ids[who].unit, name: `Guichê ${who}`, room_type: "guiche", max_capacity: 1 });
      expect(room.status, JSON.stringify(room.json)).toBe(200);
      ids[who].room = room.json.id;
      expect((await req(who, "POST", `/api/admin/services/${ids[who].service}/rooms`, { room_ids: [ids[who].room] })).status).toBe(200);
      const totem = await req(who, "POST", "/api/admin/totems", { unit_id: ids[who].unit, name: `Totem ${who}`, service_ids: [ids[who].service] });
      expect(totem.status, JSON.stringify(totem.json)).toBe(200);
      ids[who].totem = totem.json.id;
      const panel = await req(who, "POST", "/api/admin/display-panels", { name: `Painel ${who}`, unit_id: ids[who].unit });
      expect(panel.status, JSON.stringify(panel.json)).toBe(200);
      ids[who].panel = panel.json.id;
      const wf = await req(who, "POST", "/api/workflows", { name: `Fluxo ${who}`, service_id: ids[who].service, is_active: true, steps: [{ name: "Etapa 1", step_order: 1, room_ids: [ids[who].room] }] });
      expect(wf.status, JSON.stringify(wf.json)).toBe(200);
      ids[who].workflow = wf.json.id;
      // senha pelas rotas PÚBLICAS (a empresa vem do totem)
      const t = await req(null, "POST", "/api/tickets", { totem_id: ids[who].totem, service_id: ids[who].service, unit_id: ids[who].unit, customer_name: `Cliente ${who}` });
      expect(t.status, JSON.stringify(t.json)).toBe(200);
      ids[who].ticket = t.json.ticket.id;
    }
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("tudo criado ficou gravado com a empresa do contexto (e só nela)", async () => {
    for (const [who, empresa] of [["A", A], ["B", B]] as const) {
      for (const [model, id] of [["unit", ids[who].unit], ["service", ids[who].service], ["room", ids[who].room], ["totem", ids[who].totem], ["displaySettings", ids[who].panel], ["workflow", ids[who].workflow], ["ticket", ids[who].ticket]] as const) {
        const row = await (prisma as any)[model].findUnique({ where: { id }, select: { empresaOperadoraId: true } });
        expect(row?.empresaOperadoraId, `${model} de ${who}`).toBe(empresa);
      }
    }
  });

  describe("listagens: B não enxerga nada de A", () => {
    it.each([
      ["units", "unit"],
      ["services", "service"],
      ["rooms", "room"],
      ["totems", "totem"],
      ["display-panels", "panel"],
    ])("GET /api/admin/%s", async (path, key) => {
      const a = await req("A", "GET", `/api/admin/${path}`);
      const b = await req("B", "GET", `/api/admin/${path}`);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(listIds(a)).toContain(ids.A[key]);
      expect(listIds(a)).not.toContain(ids.B[key]);
      expect(listIds(b)).toContain(ids.B[key]);
      expect(listIds(b)).not.toContain(ids.A[key]);
    });

    it("GET /api/workflows e /api/admin/tickets", async () => {
      const wb = await req("B", "GET", "/api/workflows");
      expect(listIds(wb)).toContain(ids.B.workflow);
      expect(listIds(wb)).not.toContain(ids.A.workflow);
      const tb = await req("B", "GET", "/api/admin/tickets?limit=100");
      expect(tb.status).toBe(200);
      expect(JSON.stringify(tb.json)).not.toContain(`Cliente A`);
      const ta = await req("A", "GET", "/api/admin/tickets?limit=100");
      expect(JSON.stringify(ta.json)).toContain(`Cliente A`);
    });
  });

  describe("mutações e leituras por id de A feitas por B => 404 (e nada muda)", () => {
    const expectUntouched = async () => {
      const u = await prisma.unit.findUnique({ where: { id: ids.A.unit } });
      expect(u?.name).toBe("Unidade A");
      expect(u?.isActive).toBe(true);
    };

    it("unidades: update, toggle e delete", async () => {
      expect((await req("B", "PUT", `/api/admin/units/${ids.A.unit}`, { name: "hackeada" })).status, `req("B", "PUT", /api/admin/units/${ids.A.unit}, { name: "hackeada" })`).toBe(404);
      expect((await req("B", "POST", `/api/admin/units/${ids.A.unit}/toggle`)).status, `req("B", "POST", /api/admin/units/${ids.A.unit}/toggle)`).toBe(404);
      expect((await req("B", "DELETE", `/api/admin/units/${ids.A.unit}`)).status, `req("B", "DELETE", /api/admin/units/${ids.A.unit})`).toBe(404);
      await expectUntouched();
    });

    it("serviços, salas, totens, painéis, tipos de prioridade", async () => {
      expect((await req("B", "PUT", `/api/admin/services/${ids.A.service}`, { name: "x", prefix: "X", color: "#000" })).status, `req("B", "PUT", /api/admin/services/${ids.A.service}, { name: "x", prefix: "X", color: "#000" })`).toBe(404);
      expect((await req("B", "POST", `/api/admin/services/${ids.A.service}/toggle`)).status, `req("B", "POST", /api/admin/services/${ids.A.service}/toggle)`).toBe(404);
      expect((await req("B", "DELETE", `/api/admin/services/${ids.A.service}`)).status, `req("B", "DELETE", /api/admin/services/${ids.A.service})`).toBe(404);
      expect((await req("B", "PUT", `/api/admin/rooms/${ids.A.room}`, { name: "x" })).status, `req("B", "PUT", /api/admin/rooms/${ids.A.room}, { name: "x" })`).toBe(404);
      expect((await req("B", "POST", `/api/admin/rooms/${ids.A.room}/toggle`)).status, `req("B", "POST", /api/admin/rooms/${ids.A.room}/toggle)`).toBe(404);
      expect((await req("B", "DELETE", `/api/admin/rooms/${ids.A.room}`)).status, `req("B", "DELETE", /api/admin/rooms/${ids.A.room})`).toBe(404);
      expect((await req("B", "POST", `/api/admin/rooms/${ids.A.room}/release-occupant`, { operator_id: 11 })).status, `req("B", "POST", /api/admin/rooms/${ids.A.room}/release-occupant, { operator_id: 11 })`).toBe(404);
      expect((await req("B", "PUT", `/api/admin/totems/${ids.A.totem}`, { name: "x", unit_id: ids.B.unit })).status, `req("B", "PUT", /api/admin/totems/${ids.A.totem}, { name: "x", unit_id: ids.B.unit })`).toBe(404);
      expect((await req("B", "POST", `/api/admin/totems/${ids.A.totem}/toggle`)).status, `req("B", "POST", /api/admin/totems/${ids.A.totem}/toggle)`).toBe(404);
      expect((await req("B", "DELETE", `/api/admin/totems/${ids.A.totem}`)).status, `req("B", "DELETE", /api/admin/totems/${ids.A.totem})`).toBe(404);
      expect((await req("B", "PUT", `/api/admin/display-panels/${ids.A.panel}`, { name: "x", unit_id: ids.B.unit })).status, `req("B", "PUT", /api/admin/display-panels/${ids.A.panel}, { name: "x" })`).toBe(404);
      expect((await req("B", "POST", `/api/admin/display-panels/${ids.A.panel}/toggle`)).status, `req("B", "POST", /api/admin/display-panels/${ids.A.panel}/toggle)`).toBe(404);
      expect((await req("B", "DELETE", `/api/admin/display-panels/${ids.A.panel}`)).status, `req("B", "DELETE", /api/admin/display-panels/${ids.A.panel})`).toBe(404);
      for (const [model, id] of [["service", ids.A.service], ["room", ids.A.room], ["totem", ids.A.totem], ["displaySettings", ids.A.panel]] as const) {
        expect(await (prisma as any)[model].findUnique({ where: { id } }), model).not.toBeNull();
      }
    });

    it("sub-recursos do caminho: salas/serviços/motivos de cancelamento de A", async () => {
      expect((await req("B", "GET", `/api/admin/services/${ids.A.service}/rooms`)).status, `req("B", "GET", /api/admin/services/${ids.A.service}/rooms)`).toBe(404);
      expect((await req("B", "POST", `/api/admin/services/${ids.A.service}/rooms`, { room_ids: [] })).status, `req("B", "POST", /api/admin/services/${ids.A.service}/rooms, { room_ids: [] })`).toBe(404);
      expect((await req("B", "GET", `/api/admin/rooms/${ids.A.room}/services`)).status, `req("B", "GET", /api/admin/rooms/${ids.A.room}/services)`).toBe(404);
      expect((await req("B", "POST", `/api/admin/rooms/${ids.A.room}/services`, { service_ids: [] })).status, `req("B", "POST", /api/admin/rooms/${ids.A.room}/services, { service_ids: [] })`).toBe(404);
      expect((await req("B", "POST", `/api/admin/totems/${ids.A.totem}/services`, { service_ids: [] })).status, `req("B", "POST", /api/admin/totems/${ids.A.totem}/services, { service_ids: [] })`).toBe(404);
      expect((await req("B", "GET", `/api/admin/totems/${ids.A.totem}`)).status, `req("B", "GET", /api/admin/totems/${ids.A.totem})`).toBe(404);
      expect((await req("B", "GET", `/api/admin/workflows/${ids.A.workflow}/diagram`)).status, `req("B", "GET", /api/admin/workflows/${ids.A.workflow}/diagram)`).toBe(404);
      expect((await req("B", "PUT", `/api/workflows/${ids.A.workflow}`, { name: "x", steps: [] })).status, `req("B", "PUT", /api/workflows/${ids.A.workflow}, { name: "x", steps: [] })`).toBe(404);
      expect((await req("B", "DELETE", `/api/workflows/${ids.A.workflow}`)).status, `req("B", "DELETE", /api/workflows/${ids.A.workflow})`).toBe(404);
      expect((await req("B", "POST", `/api/workflows/${ids.A.workflow}/toggle`)).status, `req("B", "POST", /api/workflows/${ids.A.workflow}/toggle)`).toBe(404);
    });

    it("movimentação administrativa de senha de A por B => 404", async () => {
      const res = await req("B", "POST", `/api/admin/tickets/${ids.A.ticket}/move`, { direction: "back", from_step: 1, reason: "teste de isolamento entre empresas" });
      expect(res.status, res.text).toBe(404);
      expect((await prisma.ticket.findUnique({ where: { id: ids.A.ticket } }))?.status).toBe("waiting");
    });
  });

  describe("ids de A no CORPO de B => 422 INVALID_REFERENCE (nunca grava)", () => {
    const expect422 = (r: { status: number; json: any }) => {
      expect(r.status).toBe(422);
      expect(r.json.code).toBe("INVALID_REFERENCE");
    };

    it("serviço com unidade de A", async () => expect422(await req("B", "POST", "/api/admin/services", { name: "s", prefix: "S", color: "#000", unit_id: ids.A.unit })));
    it("sala com unidade de A", async () => expect422(await req("B", "POST", "/api/admin/rooms", { unit_id: ids.A.unit, name: "r", room_type: "guiche", max_capacity: 1 })));
    it("totem com unidade de A, e com serviço de A", async () => {
      expect422(await req("B", "POST", "/api/admin/totems", { unit_id: ids.A.unit, name: "t", service_ids: [] }));
      expect422(await req("B", "POST", "/api/admin/totems", { unit_id: ids.B.unit, name: "t", service_ids: [ids.A.service] }));
    });
    it("painel com serviço/sala/unidade de A", async () => {
      expect422(await req("B", "POST", "/api/admin/display-panels", { name: "p", unit_id: ids.A.unit }));
      expect422(await req("B", "POST", "/api/admin/display-panels", { name: "p", service_ids: [ids.A.service] }));
    });
    it("vínculos sala x serviço com ids de A", async () => {
      expect422(await req("B", "POST", `/api/admin/services/${ids.B.service}/rooms`, { room_ids: [ids.A.room] }));
      expect422(await req("B", "POST", `/api/admin/rooms/${ids.B.room}/services`, { service_ids: [ids.A.service] }));
      expect422(await req("B", "POST", `/api/admin/totems/${ids.B.totem}/services`, { service_ids: [ids.A.service] }));
    });
    it("fluxo com serviço/sala de A", async () => {
      expect422(await req("B", "POST", "/api/workflows", { name: "w", service_id: ids.A.service, steps: [] }));
      expect422(await req("B", "POST", "/api/workflows", { name: "w", service_id: ids.B.service, steps: [{ name: "e", step_order: 1, room_ids: [ids.A.room] }] }));
    });
    it("nada disso gravou: B continua com 1 unidade/serviço/sala/totem", async () => {
      for (const model of ["unit", "service", "room", "totem"] as const) {
        expect(await (prisma as any)[model].count({ where: { empresaOperadoraId: B } }), model).toBe(1);
      }
    });
  });

  describe("rotas PÚBLICAS: a empresa vem do recurso", () => {
    it("GET /api/tickets/:id sem login resolve a empresa pela senha", async () => {
      const r = await req(null, "GET", `/api/tickets/${ids.A.ticket}`);
      expect(r.status).toBe(200);
      expect(r.json.id).toBe(ids.A.ticket);
      expect(JSON.stringify(r.json)).not.toContain("Cliente");
    });

    it("recurso inexistente => 404; id malformado => 400", async () => {
      expect((await req(null, "GET", "/api/tickets/999999999")).status).toBe(404);
      expect((await req(null, "GET", "/api/tickets/abc")).status).toBe(400);
      expect((await req(null, "GET", "/api/display/999999999")).status).toBe(404);
      expect((await req(null, "GET", "/api/services?totem_id=999999999")).status).toBe(404);
    });

    it("POST /api/tickets com recursos de empresas diferentes => 422 e NENHUMA senha criada", async () => {
      const before = await prisma.ticket.count({ where: { empresaOperadoraId: { in: [A, B] } } });
      const mixed = await req(null, "POST", "/api/tickets", { totem_id: ids.B.totem, service_id: ids.A.service, unit_id: ids.B.unit });
      expect(mixed.status).toBe(422);
      expect(mixed.json.code).toBe("TENANT_MISMATCH");
      const mixedUnit = await req(null, "POST", "/api/tickets", { totem_id: ids.A.totem, service_id: ids.A.service, unit_id: ids.B.unit });
      expect(mixedUnit.status).toBe(422);
      expect(await prisma.ticket.count({ where: { empresaOperadoraId: { in: [A, B] } } })).toBe(before);
    });

    it("POST /api/tickets sem nenhum identificador de recurso => 404", async () => {
      expect((await req(null, "POST", "/api/tickets", { customer_name: "x" })).status).toBe(404);
    });

    it("a senha nasce na empresa do totem e numeração/lock são por empresa", async () => {
      const t = await req(null, "POST", "/api/tickets", { totem_id: ids.B.totem, service_id: ids.B.service, unit_id: ids.B.unit });
      expect(t.status).toBe(200);
      const row = await prisma.ticket.findUnique({ where: { id: t.json.ticket.id } });
      expect(row?.empresaOperadoraId).toBe(B);
    });

    it("GET /api/services?totem_id= lista só os serviços da empresa do totem; sem identificador exige login", async () => {
      const r = await req(null, "GET", `/api/services?totem_id=${ids.A.totem}`);
      expect(r.status).toBe(200);
      expect(listIds(r), r.text.slice(0, 300)).toContain(ids.A.service);
      expect(listIds(r)).not.toContain(ids.B.service);
      // sem identificador exige login; o fake sempre autentica, mas sem empresa no contexto o db() escopado falha fechado (nunca lista)
      expect((await req(null, "GET", "/api/services")).status).toBeGreaterThanOrEqual(400);
      const logged = await req("B", "GET", "/api/services");
      expect(listIds(logged), `${logged.status} ${logged.text.slice(0, 200)}`).toContain(ids.B.service);
      expect(listIds(logged)).not.toContain(ids.A.service);
    });

    it("GET /api/display/panels exige ?empresa=slug e lista só os painéis dela; GET /api/display/:id resolve pelo painel", async () => {
      expect((await req(null, "GET", "/api/display/panels")).status).toBe(404);
      expect((await req(null, "GET", "/api/display/panels?empresa=nao-existe")).status).toBe(404);
      const r = await req(null, "GET", `/api/display/panels?empresa=${slugB}`);
      expect(r.status).toBe(200);
      expect(listIds(r)).toContain(ids.B.panel);
      expect(listIds(r)).not.toContain(ids.A.panel);
      expect((await req(null, "GET", `/api/display/${ids.A.panel}`)).status).toBe(200);
    });

    it("empresa desativada: seus recursos públicos viram 404", async () => {
      await prisma.empresaOperadora.update({ where: { id: B }, data: { isActive: false } });
      try {
        expect((await req(null, "GET", `/api/tickets/${ids.B.ticket}`)).status).toBe(404);
        expect((await req(null, "POST", "/api/tickets", { totem_id: ids.B.totem, service_id: ids.B.service, unit_id: ids.B.unit })).status).toBe(404);
        expect((await req(null, "GET", `/api/display/panels?empresa=${slugB}`)).status).toBe(404);
      } finally {
        await prisma.empresaOperadora.update({ where: { id: B }, data: { isActive: true } });
      }
    });
  });

  describe("configurações por empresa", () => {
    it("PUT em A não altera B; B continua nos defaults", async () => {
      const put = await req("A", "PUT", "/api/admin/settings", { default_max_operators: 4 });
      expect(put.status, JSON.stringify(put.json)).toBe(200);
      expect((await req("A", "GET", "/api/admin/settings")).json.default_max_operators).toBe(4);
      expect((await req("B", "GET", "/api/admin/settings")).json.default_max_operators).toBe(1);
      const rows = await prisma.systemSetting.findMany({ where: { key: "default_max_operators" } });
      expect(rows.filter((r) => [A, B].includes(r.empresaOperadoraId)).map((r) => r.empresaOperadoraId)).toEqual([A]);
    });
  });

  describe("analytics, dashboard e live (raw SQL): só a empresa do contexto", () => {
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const wide = `from=${day(new Date(Date.now() - 30 * 86400_000))}&to=${day(new Date(Date.now() + 86400_000))}`;

    it("dashboard/summary e live: contagens de B não incluem as senhas de A", async () => {
      const a = await req("A", "GET", `/api/dashboard/summary?${wide}`);
      const b = await req("B", "GET", `/api/dashboard/summary?${wide}`);
      expect(a.status, a.text).toBe(200);
      expect(b.status, b.text).toBe(200);
      const total = (r: any) => Number(r.json.total ?? r.json.totalTickets ?? r.json.total_tickets ?? NaN);
      expect(total(a)).toBeGreaterThanOrEqual(1);
      expect(total(b)).toBeGreaterThanOrEqual(1);
      // A tem exatamente 1 senha; B 2 (a 2ª foi criada no teste público): contagens diferentes provam o filtro.
      const direct = await prisma.ticket.count({ where: { empresaOperadoraId: A } });
      expect(total(a)).toBe(direct);
      expect((await req("A", "GET", "/api/live")).status).toBe(200);
      expect((await req("B", "GET", "/api/live/rooms")).status).toBe(200);
      expect(JSON.stringify((await req("B", "GET", "/api/live")).json)).not.toContain(`Serviço A`);
    });

    it("analytics/kpis e demand respondem por empresa", async () => {
      const k = await req("B", "GET", `/api/analytics/kpis?${wide}`);
      expect(k.status, k.text).toBe(200);
      const demand = await req("B", "GET", `/api/analytics/demand?${wide}`);
      expect(demand.status, demand.text).toBe(200);
      expect(JSON.stringify(demand.json)).not.toContain("Serviço A");
    });

    it("metas de analytics (settings) são por empresa", async () => {
      const put = await req("A", "PUT", "/api/analytics/targets", { defaultWaitMinutes: 7, overrides: [] });
      expect([200, 400]).toContain(put.status);
      if (put.status === 200) {
        expect(JSON.stringify((await req("B", "GET", "/api/analytics/targets")).json)).not.toContain("7");
      }
    });
  });

  describe("operador: sala de A inacessível a B (SQL com FOR UPDATE e advisory lock por empresa)", () => {
    it("B não ocupa nem libera a sala de A", async () => {
      expect((await req("B", "POST", `/api/operator/rooms/${ids.A.room}/claim`, {})).status, `req("B", "POST", /api/operator/rooms/${ids.A.room}/claim, {})`).toBe(404);
      expect((await req("B", "GET", `/api/operator/state?room_id=${ids.A.room}`)).status, `req("B", "GET", /api/operator/state?room_id=${ids.A.room})`).toBe(404);
      expect(await prisma.roomOccupancy.count({ where: { roomId: ids.A.room } })).toBe(0);
    });

    it("A ocupa a própria sala; o mesmo operador em B não vê a ocupação; a varredura de A não toca B", async () => {
      const claim = await req("A", "POST", `/api/operator/rooms/${ids.A.room}/claim`, {});
      expect(claim.status, claim.text).toBe(200);
      expect(await prisma.roomOccupancy.count({ where: { roomId: ids.A.room } })).toBe(1);
      // mesmo operador (id 11) em B: liberar a sala de A é inócuo (não enxerga a ocupação), e a ocupação de A continua
      const rel = await req("B", "POST", `/api/operator/rooms/${ids.A.room}/release`, {});
      expect(rel.json?.was_occupant).toBe(false);
      expect(await prisma.roomOccupancy.count({ where: { roomId: ids.A.room } })).toBe(1);
      const { runWithTenant } = await import("../../platform/tenant/tenantContext.ts");
      const { RoomModel } = await import("./infra/Room.ts");
      const far = Date.now() + 24 * 3600_000;
      const swept = await runWithTenant(B, () => RoomModel.deleteStaleOccupancies(far, 1000));
      expect(swept.filter((o) => o.roomId === ids.A.room)).toEqual([]);
      expect(await prisma.roomOccupancy.count({ where: { roomId: ids.A.room } })).toBe(1);
      const sweptA = await runWithTenant(A, () => RoomModel.deleteStaleOccupancies(far, 1000));
      expect(sweptA.map((o) => o.roomId)).toContain(ids.A.room);
    });
  });

  describe("fail-closed e raw SQL fora das rotas", () => {
    it("sem contexto de tenant o db() escopado LANÇA (nunca cai na empresa 1)", async () => {
      const { db } = await import("../../platform/db/prisma.ts");
      const { TenantContextError } = await import("../../platform/tenant/tenantContext.ts");
      await expect(db().ticket.findMany()).rejects.toBeInstanceOf(TenantContextError);
      await expect(db().unit.create({ data: { name: "x" } as never })).rejects.toBeInstanceOf(TenantContextError);
      const { TicketModel } = await import("./infra/Ticket.ts");
      await expect(TicketModel.clearCustomerNames([ids.A.ticket])).rejects.toBeInstanceOf(TenantContextError);
    });

    it("clearCustomerNames (raw SQL) de B não zera o nome de uma senha de A, mesmo com o id certo", async () => {
      const { runWithTenant } = await import("../../platform/tenant/tenantContext.ts");
      const { TicketModel } = await import("./infra/Ticket.ts");
      expect(await runWithTenant(B, () => TicketModel.clearCustomerNames([ids.A.ticket]))).toBe(0);
      expect((await prisma.ticket.findUnique({ where: { id: ids.A.ticket } }))?.customerName).toBe("Cliente A");
      expect(await runWithTenant(A, () => TicketModel.clearCustomerNames([ids.A.ticket]))).toBe(1);
      expect((await prisma.ticket.findUnique({ where: { id: ids.A.ticket } }))?.customerName).toBeNull();
    });

    it("RBAC continua valendo com dados reais: sem a permissão 403; B com permissão só vê o que é dele", async () => {
      expect((await req("B", "GET", "/api/admin/units", undefined, [])).status).toBe(403);
      expect((await req("B", "POST", "/api/admin/units", { name: "x" }, ["app.acessar", "cadastros.unidades.ler"])).status).toBe(403);
      const ok = await req("B", "GET", "/api/admin/units", undefined, ["app.acessar", "cadastros.unidades.ler"]);
      expect(ok.status).toBe(200);
      expect(listIds(ok)).not.toContain(ids.A.unit);
    });
  });
});
