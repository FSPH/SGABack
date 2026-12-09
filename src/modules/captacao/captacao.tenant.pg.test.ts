/**
 * Isolamento por empresa na CAPTAÇÃO, ponta a ponta contra Postgres REAL (Prisma + extensão de tenant + raw SQL + rotas Hono admin e públicas).
 * Só roda com CAPTACAO_TEST_DATABASE_URL (ou CHAMADA_/IDENTIDADE_TEST_DATABASE_URL) apontando para um banco já migrado (prisma migrate deploy)
 * e DESCARTÁVEL; sem a variável é ignorado (CI sem Postgres). Cada execução cria empresas com slugs únicos e não apaga dados existentes.
 *
 * Admin: authMiddleware trocado por um fake que lê `x-empresa` e `x-perms` e abre runWithTenant(empresa), como o real. Públicas: o
 * middleware publicTenant REAL resolve a empresa pelo slug/registro. Rotas, db() escopado e SQL são os REAIS.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const PG_URL = process.env.CAPTACAO_TEST_DATABASE_URL ?? process.env.CHAMADA_TEST_DATABASE_URL ?? process.env.IDENTIDADE_TEST_DATABASE_URL;
const run = Math.random().toString(36).slice(2, 8);

vi.mock("../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../test/fakeAuthTenant.ts")).fakeAuthWithTenant,
}));
vi.mock("./infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

describe.skipIf(!PG_URL)("Captação: isolamento por empresa (Postgres real)", () => {
  let app: import("hono").Hono;
  let prisma: import("@prisma/client").PrismaClient;
  const E = {} as Record<"A" | "B" | "I", number>;
  const slug = {} as Record<"A" | "B" | "I", string>;
  const ids = { A: {} as Record<string, number>, B: {} as Record<string, number> };
  const codes = {} as Record<"A" | "B", string>;

  const req = async (as: "A" | "B" | null, method: string, path: string, body?: unknown, perms?: string[]) => {
    const headers: Record<string, string> = { "content-type": "application/json", "x-user": JSON.stringify({ id: 11 }) };
    if (as) headers["x-empresa"] = String(E[as]);
    if (perms) headers["x-perms"] = perms.join(",");
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* corpo não JSON */ }
    return { status: res.status, json, text };
  };
  const admin = (as: "A" | "B", method: string, path: string, body?: unknown, perms?: string[]) => req(as, method, `/api/admin/captacao${path}`, body, perms);
  const pub = (path: string) => req(null, "GET", `/api/public/captacao${path}`);
  const listIds = (r: { json: any }) => (Array.isArray(r.json) ? r.json : (r.json?.data ?? r.json?.items ?? [])).map((x: any) => x.id);

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL;
    process.env.NODE_ENV = "test";
    process.env.CAPTACAO_PEPPER = "pepper-de-teste-com-mais-de-trinta-e-dois-caracteres";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { Hono } = await import("hono");
    const { dbUnscoped } = await import("../../platform/db/prisma.ts");
    const { errorHandler } = await import("../../platform/http/errorHandler.ts");
    await import("../../test/registerChamadaPermissions.ts");
    prisma = dbUnscoped();
    for (const [k, active] of [["A", true], ["B", true], ["I", false]] as const) {
      slug[k] = `cap${k.toLowerCase()}-${run}`;
      E[k] = (await prisma.empresaOperadora.create({ data: { nome: `Emp${k}`, slug: slug[k], isActive: active } })).id;
    }

    app = new Hono();
    app.onError(errorHandler);
    app.route("/api/admin/captacao", (await import("./http/routes/captacaoAdmin.ts")).default);
    app.route("/api/public/captacao", (await import("./http/routes/captacaoPublic.ts")).default);

    for (const who of ["A", "B"] as const) {
      const unit = await prisma.unit.create({ data: { empresaOperadoraId: E[who], name: `Unidade ${who}` } });
      const svc = await prisma.service.create({ data: { empresaOperadoraId: E[who], name: `Serviço ${who}`, prefix: who, unitId: unit.id } });
      ids[who].unit = unit.id;
      ids[who].service = svc.id;
      // MESMO slug nas duas empresas: a unicidade é por empresa.
      const agenda = await admin(who, "POST", "/agendas", { slug: "doacao", name: `Doação ${who}`, unitId: unit.id, serviceId: svc.id, slotCapacity: 2 });
      expect(agenda.status, agenda.text).toBe(201);
      ids[who].agenda = agenda.json.id;
      await prisma.captacaoAgenda.update({ where: { id: agenda.json.id }, data: { status: "ACTIVE" } });
      // Consentimento POR EMPRESA (texto distinto em cada uma): sem ele a agenda não é oferecida ao público.
      const consent = await admin(who, "PUT", "/consent-config", { privacyNotice: `Aviso de privacidade da empresa ${who}. `.padEnd(220, "x"), healthConsentText: null, guardianConsentText: null, ifVersion: null }, ["sistema.consentimento.gerir"]);
      expect(consent.status, consent.text).toBeLessThan(300);
      const tipo = await admin(who, "POST", "/tipos-acao", { nome: `Tipo ${who}`, descricao: "d" });
      expect(tipo.status, tipo.text).toBe(201);
      ids[who].tipo = tipo.json.id;
      const parceiro = await admin(who, "POST", "/parceiros", { name: `Parceiro ${who}` });
      expect(parceiro.status, parceiro.text).toBe(201);
      ids[who].parceiro = parceiro.json.id;
      const camp = await admin(who, "POST", "/campanhas", {
        name: `Campanha ${who}`, slug: "campanha", campaignCode: `c-${who}`, actionTypeId: tipo.json.id, startsOn: "2026-11-01", endsOn: "2026-12-31",
        unitId: unit.id, serviceId: svc.id, locationType: "UNIDADE_FIXA", goalDonors: 10,
      });
      expect(camp.status, camp.text).toBe(201);
      ids[who].campanha = camp.json.id;
      // Código curto gravado direto (a rotação pela rota exige campanha ativa com agenda; aqui só interessa a resolução pelo registro).
      const { generateShortCode } = await import("./infra/captacaoToken.ts");
      codes[who] = generateShortCode();
      await prisma.captacaoCampanha.update({ where: { id: camp.json.id }, data: { inviteShortCode: codes[who] } });
      expect(codes[who], "código curto do convite").toBeTruthy();
    }
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("tudo foi gravado com a empresa do contexto (e só nela)", async () => {
    for (const who of ["A", "B"] as const) {
      for (const [model, id] of [["captacaoAgenda", ids[who].agenda], ["captacaoCampanha", ids[who].campanha], ["captacaoParceiro", ids[who].parceiro], ["captacaoTipoAcao", ids[who].tipo]] as const) {
        const row = await (prisma as any)[model].findUnique({ where: { id }, select: { empresaOperadoraId: true } });
        expect(row?.empresaOperadoraId, `${model} de ${who}`).toBe(E[who]);
      }
    }
  });

  describe("listagens: B não enxerga nada de A", () => {
    it.each([["agendas", "agenda"], ["campanhas", "campanha"], ["parceiros", "parceiro"], ["tipos-acao", "tipo"]])("GET /%s", async (path, key) => {
      const a = await admin("A", "GET", `/${path}`);
      const b = await admin("B", "GET", `/${path}`);
      expect(a.status, a.text).toBe(200);
      expect(b.status, b.text).toBe(200);
      expect(listIds(a)).toContain(ids.A[key]);
      expect(listIds(a)).not.toContain(ids.B[key]);
      expect(listIds(b)).toContain(ids.B[key]);
      expect(listIds(b)).not.toContain(ids.A[key]);
    });
  });

  describe("id de A usado por B => 404 e nada muda", () => {
    it("agenda: GET/PUT/DELETE/regras/questionário", async () => {
      const id = ids.A.agenda;
      expect((await admin("B", "GET", `/agendas/${id}`)).status).toBe(404);
      expect((await admin("B", "PUT", `/agendas/${id}`, { name: "invadida" })).status).toBe(404);
      expect((await admin("B", "GET", `/agendas/${id}/questionario`)).status).toBe(404);
      expect((await admin("B", "GET", `/agendas/${id}/agendamentos`)).status).toBe(404);
      expect((await admin("B", "DELETE", `/agendas/${id}`)).status).toBe(404);
      const row = await prisma.captacaoAgenda.findUnique({ where: { id } });
      expect(row?.name).toBe("Doação A");
    });

    it("DELETE de agenda/agendamento inexistente ou de outra empresa => 404 (nunca 500)", async () => {
      for (const as of ["A", "B"] as const) {
        const a = await admin(as, "DELETE", "/agendas/999999999");
        expect(a.status, a.text).toBe(404);
        const g = await admin(as, "DELETE", "/agendamentos/999999999");
        expect(g.status, g.text).toBe(404);
      }
      const start = new Date("2030-01-07T12:00:00Z");
      const appt = await prisma.captacaoAgendamento.create({
        data: { empresaOperadoraId: E.A, agendaId: ids.A.agenda, slotDate: start, slotStart: start, status: "CANCELADO", tokenHash: `h-${run}-del`, personKey: `pk-${run}`, consentVersion: "v1", consentAt: start, consentSource: "AGENDA" } as any,
      });
      const cross = await admin("B", "DELETE", `/agendamentos/${appt.id}`);
      expect(cross.status, cross.text).toBe(404);
    });

    it("campanha, parceiro e tipo de ação", async () => {
      expect((await admin("B", "GET", `/campanhas/${ids.A.campanha}`)).status).toBe(404);
      expect((await admin("B", "GET", `/campanhas/${ids.A.campanha}/convite`)).status).toBe(404);
      expect((await admin("B", "DELETE", `/campanhas/${ids.A.campanha}`)).status).toBe(404);
      expect((await admin("B", "PUT", `/parceiros/${ids.A.parceiro}`, { name: "invadido" })).status).toBe(404);
      expect((await admin("B", "DELETE", `/parceiros/${ids.A.parceiro}`)).status).toBe(404);
      expect((await admin("B", "PATCH", `/tipos-acao/${ids.A.tipo}`, { nome: "invadido" })).status).toBe(404);
      expect((await admin("B", "DELETE", `/tipos-acao/${ids.A.tipo}`)).status).toBe(404);
      expect((await prisma.captacaoParceiro.findUnique({ where: { id: ids.A.parceiro } }))?.name).toBe("Parceiro A");
      expect(await prisma.captacaoTipoAcao.findUnique({ where: { id: ids.A.tipo } })).not.toBeNull();
      expect(await prisma.captacaoCampanha.findUnique({ where: { id: ids.A.campanha } })).not.toBeNull();
    });

    it("vincular a agenda de A à campanha de B => 404", async () => {
      expect((await admin("B", "PUT", `/campanhas/${ids.B.campanha}/agendas/${ids.A.agenda}`)).status).toBe(404);
    });
  });

  describe("referências de OUTRA empresa no corpo => erro (nunca grava)", () => {
    it("agenda com unidade/serviço de A criada por B", async () => {
      const r = await admin("B", "POST", "/agendas", { slug: "x-ref", name: "Ref", unitId: ids.A.unit, serviceId: ids.A.service, slotCapacity: 1 });
      expect(r.status, r.text).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      expect(await prisma.captacaoAgenda.findFirst({ where: { slug: "x-ref" } })).toBeNull();
    });

    it("campanha com tipo de ação de A criada por B", async () => {
      const r = await admin("B", "POST", "/campanhas", {
        name: "Ref", slug: "ref", campaignCode: "ref", actionTypeId: ids.A.tipo, startsOn: "2026-11-01", endsOn: "2026-12-31",
        unitId: ids.B.unit, serviceId: ids.B.service, locationType: "UNIDADE_FIXA", goalDonors: 1,
      });
      expect(r.status, r.text).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      expect(await prisma.captacaoCampanha.findFirst({ where: { slug: "ref" } })).toBeNull();
    });
  });

  describe("página e consentimento: um por empresa, criados sob demanda", () => {
    it("cada empresa lê/grava a sua página sem afetar a outra", async () => {
      const a = await admin("A", "GET", "/pagina");
      const b = await admin("B", "GET", "/pagina");
      expect(a.status, a.text).toBe(200);
      expect(b.status, b.text).toBe(200);
      expect(await prisma.captacaoPaginaAgendamento.count({ where: { empresaOperadoraId: E.A } })).toBe(1);
      expect(await prisma.captacaoPaginaAgendamento.count({ where: { empresaOperadoraId: E.B } })).toBe(1);
    });

    it("consent-config: cada empresa lê o SEU texto (nunca o da outra)", async () => {
      const a = await admin("A", "GET", "/consent-config", undefined, ["sistema.consentimento.gerir"]);
      const b = await admin("B", "GET", "/consent-config", undefined, ["sistema.consentimento.gerir"]);
      expect(a.text).toContain("empresa A");
      expect(a.text).not.toContain("empresa B");
      expect(b.text).toContain("empresa B");
      expect(b.text).not.toContain("empresa A");
    });

    it("consent-config: só a permissão do administrador; uma cabeça por empresa", async () => {
      expect((await admin("A", "GET", "/consent-config", undefined, ["captacao.agendas.gerir"])).status).toBe(403);
      expect((await admin("A", "GET", "/consent-config", undefined, ["sistema.consentimento.gerir"])).status).toBeLessThan(500);
      expect((await admin("B", "GET", "/consent-config", undefined, ["sistema.consentimento.gerir"])).status).toBeLessThan(500);
      const heads = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM "captacao_global_consent_head" WHERE "empresa_operadora_id" IN (${E.A}, ${E.B})`;
      expect(Number(heads[0].n)).toBeLessThanOrEqual(2);
    });
  });

  describe("rotas públicas: a empresa vem do slug / do registro", () => {
    it("vitrine por empresa lista só as agendas dela; slug de agenda repetido não colide", async () => {
      const a = await pub(`/e/${slug.A}/agendas`);
      const b = await pub(`/e/${slug.B}/agendas`);
      expect(a.status, a.text).toBe(200);
      expect(b.status, b.text).toBe(200);
      expect(a.text).toContain("Doação A");
      expect(a.text).not.toContain("Doação B");
      expect(b.text).toContain("Doação B");
      expect(b.text).not.toContain("Doação A");
      const ag = await pub(`/e/${slug.A}/agendas/doacao`);
      expect(ag.status, ag.text).toBe(200);
      expect(ag.text).toContain("Doação A");
    });

    it("empresa inexistente, inativa ou URL antiga sem empresa => 404", async () => {
      expect((await pub(`/e/nao-existe-${run}/agendas`)).status).toBe(404);
      expect((await pub(`/e/${slug.I}/agendas`)).status).toBe(404);
      expect((await pub("/agendas")).status).toBe(404);
      expect((await pub("/agendas/doacao")).status).toBe(404);
    });

    it("link curto do convite resolve a empresa pela campanha (com ou sem slug) e slug divergente => 422", async () => {
      const root = await pub(`/convite-curto/${codes.A}`);
      // Sem token vigente o service responde 404 (convite não rotacionado), igual com e sem o slug da empresa certa: a resolução do tenant não muda o resultado.
      expect((await pub(`/e/${slug.A}/convite-curto/${codes.A}`)).status).toBe(root.status);
      const mismatch = await pub(`/e/${slug.B}/convite-curto/${codes.A}`);
      expect(mismatch.status, mismatch.text).toBe(422);
      const unknown = await pub(`/convite-curto/ZZZZZZZZ`);
      expect(unknown.status).toBe(404);
    });
  });

  describe("fail-closed", () => {
    it("sem contexto de tenant o db() escopado lança (nunca consulta sem filtro)", async () => {
      const { db } = await import("../../platform/db/prisma.ts");
      await expect(db().captacaoAgenda.findMany()).rejects.toBeDefined();
    });
  });

  describe("jobs por empresa", () => {
    it("forEachEmpresa roda cada empresa ativa sob o próprio contexto e a falha de uma não derruba as outras", async () => {
      const { forEachEmpresa } = await import("../../platform/tenant/tenantContext.ts");
      const { db } = await import("../../platform/db/prisma.ts");
      const seen = new Map<number, number>();
      await forEachEmpresa(async (empresaId: number) => {
        if (empresaId !== E.A && empresaId !== E.B) return;
        if (empresaId === E.A) {
          seen.set(empresaId, (await db().captacaoAgenda.findMany()).length);
          throw new Error("falha simulada em A");
        }
        seen.set(empresaId, (await db().captacaoAgenda.findMany()).length);
      }, () => {});
      expect(seen.get(E.A)).toBe(1);
      expect(seen.get(E.B)).toBe(1);
    });
  });
});
