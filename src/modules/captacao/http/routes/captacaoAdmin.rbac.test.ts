import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { agendaRow } from "../../../../test/captacaoFixtures.ts";

// Integração de RBAC com a ORDEM DE MONTAGEM REAL (createApp): authMiddleware REAL (barramento: links de menu => permissões do catálogo)
// e guards por PERMISSÃO da Captação (inclusive nas leituras: PII e dado de saúde); só o barramento (fetch) e a persistência são simulados.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../chamada/infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { createApp } = await import("../../../../app.ts");
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

function stubBarramento(links: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
      if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
      return json({}); // auditoria
    }),
  );
}

const appAccessLinks = [{ id_application: 9, path: "/captacao" }];
const adminLinks = [{ id_application: 9, path: "/admin" }];

const call = (method: string, path: string, opts: { token?: string | null; origin?: string; body?: unknown } = {}) => {
  const token = opts.token === undefined ? TOKEN : opts.token;
  return createApp().request(`/api/admin${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.origin ? { Origin: opts.origin } : {}),
    },
    body: ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(opts.body ?? {}),
  });
};

beforeEach(() => {
  prismaMock = createPrismaMock();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ id: 3, ...agendaRow(), ...data }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.CORS_ORIGINS;
});

const validAgenda = {
  slug: "doacao", name: "Doação", unitId: 1, serviceId: 2, slotCapacity: 2,
};

describe("/api/admin/captacao RBAC (authMiddleware + guards por permissão)", () => {
  it("sem token: 401 em leitura e mutação", async () => {
    stubBarramento(adminLinks);
    expect((await call("GET", "/captacao/agendas", { token: null })).status).toBe(401);
    expect((await call("POST", "/captacao/agendas", { token: null, body: validAgenda })).status).toBe(401);
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
  });

  it("usuário sem nenhum link da aplicação: 403", async () => {
    stubBarramento([{ id_application: 1, path: "/outra" }]);
    for (const [m, p] of [["GET", "/captacao/agendas"], ["POST", "/captacao/agendas"], ["GET", "/captacao/agendamentos/1"]]) {
      const res = await call(m, p, { body: validAgenda });
      expect(res.status, `${m} ${p}`).toBe(403);
      expect((await res.json()).error).toBe("Sem permissão para esta operação");
    }
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("perfil só com /captacao (sem /admin): passa nas rotas da captação, inclusive o endpoint do dia", async () => {
    stubBarramento(appAccessLinks);
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    expect((await call("GET", "/captacao/agendas")).status).toBe(200);
    expect((await call("GET", "/captacao/agendas/1")).status).toBe(200);
    expect((await call("GET", "/captacao/agendamentos?date=2026-11-03")).status).toBe(200);
    expect((await call("POST", "/captacao/agendamentos/dia/busca", { body: { q: "maria" } })).status).toBe(200);
    expect((await call("POST", "/captacao/agendas", { body: validAgenda })).status).toBe(201);
  });

  it("alias /capitacao também passa", async () => {
    stubBarramento([{ id_application: 9, path: "/capitacao" }]);
    expect((await call("GET", "/captacao/agendas")).status).toBe(200);
  });

  it("perfil só /captacao NÃO abre o resto de /api/admin (guards da Chamada intactos)", async () => {
    stubBarramento(appAccessLinks);
    expect((await call("GET", "/settings")).status).toBe(403);
    expect((await call("POST", "/units")).status).toBe(403);
  });

  it("barramento fora do ar => 503 (fail-closed), inclusive no endpoint do dia", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
        return json({}, 503);
      }),
    );
    expect((await call("GET", "/captacao/agendas")).status).toBe(503);
    expect((await call("GET", "/captacao/agendamentos")).status).toBe(503);
    expect((await call("POST", "/captacao/agendamentos/dia/busca", { body: { q: "maria" } })).status).toBe(503);
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("menor privilégio: link de outra rota da aplicação (sem /captacao nem /admin) => 403 também nas LEITURAS (PII e dados de saúde)", async () => {
    stubBarramento([{ id_application: 9, path: "/operador" }]);
    const routes: Array<[string, string]> = [
      ["GET", "/captacao/agendas"],
      ["GET", "/captacao/agendas/1"],
      ["GET", "/captacao/agendas/1/agendamentos"],
      ["GET", "/captacao/agendamentos"],
      ["POST", "/captacao/agendamentos/dia/busca"],
      ["GET", "/captacao/agendamentos/1"],
      ["POST", "/captacao/agendas"],
      ["DELETE", "/captacao/agendamentos/1"],
      ["POST", "/captacao/emails/1/reenviar"],
    ];
    for (const [m, p] of routes) {
      const res = await call(m, p, { body: validAgenda });
      expect(res.status, `${m} ${p}`).toBe(403);
    }
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("administrador: 200/201", async () => {
    stubBarramento(adminLinks);
    expect((await call("GET", "/captacao/agendas")).status).toBe(200);
    expect((await call("GET", "/captacao/agendas/1")).status).toBe(200);
    expect((await call("POST", "/captacao/agendas", { body: validAgenda })).status).toBe(201);
  });

  it("regressão: montar a captação antes não abre o resto de /api/admin para quem não é admin", async () => {
    stubBarramento([{ id_application: 9, path: "/operador" }]);
    expect((await call("GET", "/settings")).status).toBe(403);
    expect((await call("POST", "/units")).status).toBe(403);
    // Path inexistente na captação cai na cadeia do admin (requireAdmin), não vaza 404 antes da auth
    expect((await call("GET", "/captacao/nao-existe")).status).toBe(403);
  });

  it("CSRF: mutação com Origin fora da allowlist => 403 antes da auth", async () => {
    process.env.CORS_ORIGINS = "https://sga.example";
    stubBarramento(adminLinks);
    const res = await call("POST", "/captacao/agendas", { origin: "https://evil.example", body: validAgenda });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe("Origem não permitida");
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });
});

describe("/api/admin/captacao: dois níveis (gestão x atendimento)", () => {
  const atendimentoLinks = [{ id_application: 9, path: "/captacao/atendimento" }];
  const PERMITTED: Array<[string, string]> = [
    ["GET", "/captacao/agendamentos"],
    ["POST", "/captacao/agendamentos/dia/busca"],
    ["PATCH", "/captacao/agendamentos/5/status"],
  ];
  const GESTAO_ONLY: Array<[string, string]> = [
    ["GET", "/captacao/agendas"],
    ["POST", "/captacao/agendas"],
    ["GET", "/captacao/agendas/1"],
    ["PUT", "/captacao/agendas/1"],
    ["DELETE", "/captacao/agendas/1"],
    ["PUT", "/captacao/agendas/1/regras"],
    ["PUT", "/captacao/agendas/1/bloqueios"],
    ["GET", "/captacao/agendas/1/preview"],
    ["GET", "/captacao/agendas/1/questionario"],
    ["PUT", "/captacao/agendas/1/questionario"],
    ["POST", "/captacao/agendas/1/questionario/publicar"],
    ["GET", "/captacao/agendas/1/agendamentos"],
    ["POST", "/captacao/agendamentos/busca"],
    ["GET", "/captacao/agendamentos/5"],
    ["GET", "/captacao/agendamentos/calendario/resumo?from=2026-11-01&to=2026-11-07"],
    ["GET", "/captacao/agendamentos/calendario/itens?from=2026-11-01&to=2026-11-07"],
    ["POST", "/captacao/agendamentos/5/cancelar"],
    ["POST", "/captacao/agendamentos/5/cancelar-mesmo-ip"],
    ["DELETE", "/captacao/agendamentos/5"],
    ["POST", "/captacao/emails/9/reenviar"],
  ];
  const body = { q: "maria" };

  beforeEach(() => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
  });

  it("atendimento passa nas 3 rotas do check-in (nunca 401/403/503)", async () => {
    stubBarramento(atendimentoLinks);
    for (const [m, p] of PERMITTED) {
      const res = await call(m, p, { body: m === "PATCH" ? { status: "COMPARECEU" } : body });
      expect([200, 404], `${m} ${p}`).toContain(res.status);
    }
  });

  it("atendimento: alias /capitacao/atendimento também passa", async () => {
    stubBarramento([{ id_application: 9, path: "/capitacao/atendimento" }]);
    expect((await call("GET", "/captacao/agendamentos")).status).toBe(200);
  });

  it("atendimento: 403 em TODO o resto (agendas, detalhe, titular, cancelar, anonimizar, e-mails), sem tocar no banco", async () => {
    stubBarramento(atendimentoLinks);
    for (const [m, p] of GESTAO_ONLY) {
      const res = await call(m, p, { body: validAgenda });
      expect(res.status, `${m} ${p}`).toBe(403);
    }
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("calendário: gestão (/captacao e /admin) 200, atendimento e sem link 403", async () => {
    prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([]);
    const paths = [
      "/captacao/agendamentos/calendario/resumo?from=2026-11-01&to=2026-11-07",
      "/captacao/agendamentos/calendario/itens?from=2026-11-01&to=2026-11-07",
    ];
    for (const links of [appAccessLinks, adminLinks]) {
      clearAdminCache();
      stubBarramento(links);
      for (const p of paths) expect((await call("GET", p)).status, p).toBe(200);
    }
    for (const links of [atendimentoLinks, [{ id_application: 1, path: "/outra" }]]) {
      clearAdminCache();
      stubBarramento(links);
      for (const p of paths) expect((await call("GET", p)).status, p).toBe(403);
    }
  });

  it("atendimento: método errado nas rotas do check-in também é negado (POST /agendamentos, GET /status, DELETE /status): nunca 200", async () => {
    stubBarramento(atendimentoLinks);
    // Sem rota registrada para o método => 404 (nada executa); o 403 só aparece onde há rota de gestão.
    for (const [m, p] of [["POST", "/captacao/agendamentos"], ["GET", "/captacao/agendamentos/5/status"], ["DELETE", "/captacao/agendamentos/5/status"]]) {
      expect([403, 404], `${m} ${p}`).toContain((await call(m, p, { body })).status);
    }
    // DELETE /agendamentos/:id existe e é de gestão: 403 (a rota de status ao lado é do atendimento, esta não)
    expect((await call("DELETE", "/captacao/agendamentos/5")).status).toBe(403);
  });

  it("atendimento não alcança o resto de /api/admin", async () => {
    stubBarramento(atendimentoLinks);
    expect((await call("GET", "/settings")).status).toBe(403);
  });

  it("o link /captacao/atendimento NÃO concede gestão, e gestão (/captacao ou /admin) passa em tudo, inclusive no check-in", async () => {
    for (const links of [appAccessLinks, adminLinks]) {
      clearAdminCache();
      stubBarramento(links);
      for (const [m, p] of PERMITTED) {
        const res = await call(m, p, { body: m === "PATCH" ? { status: "COMPARECEU" } : body });
        expect([200, 404], `${m} ${p}`).toContain(res.status);
      }
      expect((await call("GET", "/captacao/agendas")).status).toBe(200);
      expect((await call("GET", "/captacao/agendas/1/agendamentos")).status).toBe(200);
      expect((await call("POST", "/captacao/agendas", { body: validAgenda })).status).toBe(201);
    }
  });

  it("link de atendimento de OUTRA aplicação não vale", async () => {
    stubBarramento([{ id_application: 1, path: "/captacao/atendimento" }]);
    expect((await call("GET", "/captacao/agendamentos")).status).toBe(403);
  });

  it("barramento fora do ar => 503 nas rotas de atendimento e nas de gestão", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
        return json({}, 503);
      }),
    );
    for (const [m, p] of [...PERMITTED, ["GET", "/captacao/agendas"]]) {
      expect((await call(m, p, { body })).status, `${m} ${p}`).toBe(503);
    }
  });

  it("sufixo forjado no path nunca passa no guard de atendimento (nem alcança o banco)", async () => {
    stubBarramento(atendimentoLinks);
    for (const [m, p] of [
      ["GET", "/captacao/agendas/captacao/agendamentos"],
      ["PATCH", "/captacao/agendas/1/captacao/agendamentos/5/status"],
      ["POST", "/captacao/agendamentos/5/captacao/agendamentos/dia/busca"],
    ]) {
      // 403 (rota de gestão alcançada pelo sufixo) ou 404 (nenhuma rota): nunca o handler do check-in.
      expect([403, 404], `${m} ${p}`).toContain((await call(m, p, { body: { status: "COMPARECEU", q: "maria" } })).status);
    }
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
  });

  it("HEAD /captacao/agendamentos segue o GET permitido ao atendimento (mesma permissão, sem corpo); HEAD de rota de gestão => 403", async () => {
    stubBarramento(atendimentoLinks);
    expect((await call("HEAD", "/captacao/agendamentos")).status).toBe(200);
    expect((await call("HEAD", "/captacao/agendas")).status).toBe(403);
  });

  it("caracterização: trailing slash, caixa e encoding nunca viram gestão", async () => {
    stubBarramento(atendimentoLinks);
    // Resultado real: o guard de atendimento só libera o que casa a allowlist; variantes que o router
    // não resolve para uma rota de gestão caem em 403 (ou 404 de rota inexistente), nunca em dado de gestão.
    for (const p of [
      "/captacao/AGENDAS",
      "/captacao/agendas/",
      "/captacao/%61gendas",
      "/captacao/agendas%2F1",
      "/captacao/agendamentos/5",
      "/captacao/agendamentos/5/",
    ]) {
      const res = await call("GET", p);
      expect([403, 404], p).toContain(res.status);
    }
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
    // Trailing slash na rota permitida: o router não a casa; antes caía na cadeia requireAdmin (403), agora na cadeia por permissão
    // de /api/admin (app.acessar passa, rota inexistente => 404). Nunca 200 e nunca dado de gestão.
    expect([403, 404]).toContain((await call("GET", "/captacao/agendamentos/")).status);
  });
});


describe("/api/admin/captacao/consent-config: SÓ administrador", () => {
  const putBody = { privacyNotice: null, healthConsentText: null, guardianConsentText: null, ifVersion: "G-1" };
  const gestaoLinks = [{ id_application: 9, path: "/captacao" }];
  const atendimentoLinks = [{ id_application: 9, path: "/captacao/atendimento" }];
  const ROUTES: Array<[string, unknown]> = [
    ["GET", undefined],
    ["PUT", putBody],
  ];

  beforeEach(() => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  });

  it("gestão (/captacao) e atendimento recebem 403 no GET e no PUT, sem tocar no banco", async () => {
    for (const links of [gestaoLinks, atendimentoLinks, [{ id_application: 9, path: "/operador" }]]) {
      stubBarramento(links);
      clearAdminCache();
      for (const [method, body] of ROUTES) {
        const res = await call(method, "/captacao/consent-config", { body });
        expect(res.status, `${method} ${JSON.stringify(links)}`).toBe(403);
        expect((await res.json()).error).toBe("Sem permissão para esta operação");
      }
    }
    expect(prismaMock.captacaoGlobalConsentVersion.createMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoGlobalConsentHead.update).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("outros métodos no path (POST/DELETE) também exigem admin: gestão leva 403, não 404 (guard do path inteiro)", async () => {
    stubBarramento(gestaoLinks);
    for (const method of ["POST", "DELETE", "PATCH"]) {
      expect((await call(method, "/captacao/consent-config", { body: {} })).status, method).toBe(403);
    }
  });

  it("sem token: 401; barramento fora do ar: 503 (fail-closed)", async () => {
    stubBarramento(adminLinks);
    expect((await call("GET", "/captacao/consent-config", { token: null })).status).toBe(401);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
        return json({}, 503);
      }),
    );
    clearAdminCache();
    for (const [method, body] of ROUTES) {
      expect((await call(method, "/captacao/consent-config", { body })).status, method).toBe(503);
    }
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("administrador (/admin): GET 200 com o estado, PUT 200; o gate de gestão NÃO é consultado", async () => {
    stubBarramento(adminLinks);
    const get = await call("GET", "/captacao/consent-config");
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({ consentVersion: "G-1", impact: { activeAgendas: 0 } });
    // PUT sem mudança: no-op 200 (mesmos textos do global de teste)
    const same = await call("PUT", "/captacao/consent-config", {
      body: {
        privacyNotice: prismaMock.globalConsent.rows[0].noticeText,
        healthConsentText: prismaMock.globalConsent.rows[1].noticeText,
        guardianConsentText: prismaMock.globalConsent.rows[2].noticeText,
        ifVersion: "G-1",
      },
    });
    expect(same.status).toBe(200);
  });

  it("o PUT passa pelo csrfOriginGuard (Origin estranha => 403)", async () => {
    stubBarramento(adminLinks);
    process.env.CORS_ORIGINS = "https://admin.example";
    const res = await call("PUT", "/captacao/consent-config", { origin: "https://evil.example", body: putBody });
    expect(res.status).toBe(403);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});
