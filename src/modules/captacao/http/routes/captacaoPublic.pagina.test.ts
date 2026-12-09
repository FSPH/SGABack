import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER, agendaRow, appointmentBody } from "../../../../test/captacaoFixtures.ts";

// Página de agendamento no lado público: configuração, publicação, serviços exibidos e regras (guardar, recuperar, cancelar).
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
let ip = "";
let seq = 0;
const request = (method: string, path: string, body?: unknown) => {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: body === undefined ? undefined : JSON.stringify(body) });
};
const page = (o: Record<string, unknown> = {}) => ({ id: 1, published: true, title: "Agende", subtitle: "x", headerName: "FSPH", logoUrl: null, servicesMode: "all", serviceIds: [], allowSaveData: true, allowRecover: true, allowCancel: true, emptyMessage: "Volte em breve", receiptMessage: "Leve um documento", embedDomains: ["www.fsph.se.gov.br"], embedEvents: true, updatedAt: new Date(0), ...o });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  ip = `10.9.0.${++seq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.CAPTACAO_DONOR_KEY = "k".repeat(40);
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  process.env.TRUST_PROXY_HOPS = "1";
  process.env.CAPTACAO_CAPTCHA_DISABLED = "true";
  process.env.NODE_ENV = "test";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.unit.findMany.mockResolvedValue([{ id: 1, name: "Hemocentro" }]);
  prismaMock.service.findMany.mockResolvedValue([{ id: 3, name: "Doação" }, { id: 5, name: "Cadastro" }]);
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ id: 1, slug: "a", serviceId: 3 }));
});
afterEach(() => {
  for (const k of ["CAPTACAO_DONOR_KEY", "CAPTACAO_PUBLIC_BASE_URL", "TRUST_PROXY_HOPS", "CAPTACAO_CAPTCHA_DISABLED"]) delete process.env[k];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GET /pagina", () => {
  it("devolve só o que a vitrine precisa (sem metadados de gestão)", async () => {
    prismaMock.captacaoPaginaAgendamento.upsert.mockResolvedValue(page({ servicesMode: "selected", serviceIds: [3] }));
    const res = await request("GET", "/pagina");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ published: true, title: "Agende", serviceIds: [3], rules: { saveData: true, recover: true, cancel: true }, embed: { domains: ["www.fsph.se.gov.br"], events: true }, receiptMessage: "Leve um documento" });
    expect(body).not.toHaveProperty("updatedAt");
    expect(body).not.toHaveProperty("updatedBy");
  });
});

describe("publicação e serviços exibidos", () => {
  const agendas = () => [agendaRow({ id: 1, slug: "a", serviceId: 3 }), agendaRow({ id: 2, slug: "b", serviceId: 5 })];

  it("fora do ar: vitrine e filtros vazios; novo agendamento => 503 PAGE_UNPUBLISHED sem gravar", async () => {
    prismaMock.captacaoPaginaAgendamento.upsert.mockResolvedValue(page({ published: false }));
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(agendas());
    expect((await (await request("GET", "/agendas")).json()).agendas).toEqual([]);
    expect(await (await request("GET", "/filtros")).json()).toMatchObject({ services: [], units: [] });
    const res = await request("POST", "/agendas/a/agendamentos", appointmentBody());
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("PAGE_UNPUBLISHED");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("só os serviços escolhidos aparecem na vitrine; 'todos' mostra tudo", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(agendas());
    const all = (await (await request("GET", "/agendas")).json()).agendas.map((a: any) => a.slug).sort();
    expect(all).toEqual(["a", "b"]);
    prismaMock.captacaoPaginaAgendamento.upsert.mockResolvedValue(page({ servicesMode: "selected", serviceIds: [5] }));
    expect((await (await request("GET", "/agendas")).json()).agendas.map((a: any) => a.slug)).toEqual(["b"]);
  });
});

describe("regras da página", () => {
  it("cancelar pelo código desligado => 403 CANCEL_DISABLED", async () => {
    prismaMock.captacaoPaginaAgendamento.upsert.mockResolvedValue(page({ allowCancel: false }));
    const res = await request("POST", `/agendamentos/${"A".repeat(43)}/cancelar`, {});
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CANCEL_DISABLED");
  });

  it("recuperar dados desligado => 403 RECOVER_DISABLED nos dois passos; apagar o cadastro (LGPD) continua permitido", async () => {
    prismaMock.captacaoPaginaAgendamento.upsert.mockResolvedValue(page({ allowRecover: false }));
    for (const path of ["/doadores/codigo", "/doadores/verificar"]) {
      const res = await request("POST", path, { cpf: "52998224725", email: "a@b.com", code: "123456", purpose: "PREFILL", captchaToken: "t" });
      expect(res.status, path).toBe(403);
      expect((await res.json()).code).toBe("RECOVER_DISABLED");
    }
    const erase = await request("POST", "/doadores/excluir", { cpf: "52998224725", email: "a@b.com", code: "123456" });
    expect(erase.status).not.toBe(403); // segue o fluxo normal (código inválido => 400)
  });
});
