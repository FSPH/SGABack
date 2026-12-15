import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER, SLOT, agendaRow, appointmentBody, campanhaRow, parceiroRow, questionarioRow } from "../../../../test/captacaoFixtures.ts";

// Convite das campanhas FECHADAS: admin (link, novo link, e-mail) e público (página, link curto, gate do booking), com a
// campanha em memória (o update grava de verdade), então "token estável", "novo link" e "link antigo" são provados ponta a ponta.
let prismaMock: any = createPrismaMock();
let level = "gestao";
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeUserAuth(42, () => (level === "gestao" ? undefined : ["captacao.atendimento"])),
}));
const notifyEmailQueued = vi.fn();
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: (...a: unknown[]) => notifyEmailQueued(...a) }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");
const { invalidateAvailability } = await import("../../application/captacaoAvailabilityCache.ts");
const { hashToken } = await import("../../infra/captacaoToken.ts");
const invite = await import("../../application/captacaoConvite.ts");

const ADMIN = "/api/admin/captacao";
const PUBLIC_MOUNT = "/api/public/captacao";
const PUBLIC = `${PUBLIC_MOUNT}/e/padrao`;
const ORIGIN = "https://site.example";
let ipSeq = 0;
let ip = "";
let row: any;
let rollbacks = 0;

function app() {
  const a = new Hono();
  a.route(ADMIN, captacaoAdmin);
  a.route(PUBLIC_MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a;
}
const admin = (method: string, path: string) => app().request(`${ADMIN}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
const pub = (path: string) => app().request(`${PUBLIC}${path}`, { headers: { "x-forwarded-for": ip } });
const book = (body: unknown) =>
  app().request(`${PUBLIC}/agendas/doacao-sangue/agendamentos`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });

const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);
const tokenOf = (url: string) => new URL(url).searchParams.get("c")!;
const closedCampaign = (over: Record<string, unknown> = {}) =>
  campanhaRow({
    status: "ACTIVE",
    audienceKind: "FECHADO_PARCEIRO",
    partnerId: 5,
    partner: { id: 5, name: "Hospital São Lucas", active: true, logoUrl: "https://cdn.example/logo.png" },
    tipoAcao: { id: 2, nome: "Mutirão", descricao: "x" },
    minAge: 18,
    maxAge: 60,
    ...over,
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  level = "gestao";
  rollbacks = 0;
  notifyEmailQueued.mockReset();
  invalidateAvailability();
  resetPublicRateLimits();
  ip = `10.2.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.TRUST_PROXY = "true";
  process.env.CAPTACAO_PUBLIC_BASE_URL = `${ORIGIN}/unidades/x/agendamento/confirmar#{token}`;
  setTransport({ send: vi.fn(async () => {}) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.$transaction.mockImplementation(async (cb: any) => {
    try {
      return await cb(prismaMock);
    } catch (err) {
      rollbacks += 1;
      throw err;
    }
  });
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  row = closedCampaign();
  prismaMock.captacaoCampanha.findUnique.mockImplementation(async ({ where }: any) => {
    const hit = (where.id != null && where.id === row.id) || (where.empresaOperadoraId_slug?.slug && where.empresaOperadoraId_slug.slug === row.slug) || (where.inviteShortCode && where.inviteShortCode === row.inviteShortCode);
    return hit ? { ...row } : null;
  });
  prismaMock.captacaoCampanha.update.mockImplementation(async ({ data }: any) => {
    row = { ...row, ...data };
    return { ...row };
  });
  prismaMock.captacaoParceiro.findUnique.mockResolvedValue(parceiroRow());
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 9, status: "PENDING" });
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  prismaMock.unit.findMany.mockResolvedValue([{ id: 1, name: "Hemocentro" }]);
  prismaMock.service.findMany.mockResolvedValue([{ id: 2, name: "Doação" }]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
  setTransport(undefined);
});

describe("GET /campanhas/:id/convite", () => {
  it("campanha aberta: enabled=false e nada é gravado", async () => {
    row = campanhaRow();
    const res = await admin("GET", "/campanhas/1/convite");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false, url: null, shortUrl: null, shortCode: null, rotatedAt: null, partnerName: null, partnerEmailAvailable: false });
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("campanha inexistente: 404", async () => {
    expect((await admin("GET", "/campanhas/99/convite")).status).toBe(404);
  });

  it("fechada: URL com a origem pública, link curto, parceiro e e-mail disponível; só o HASH do token é gravado", async () => {
    const body = await (await admin("GET", "/campanhas/1/convite")).json();
    expect(body).toMatchObject({ enabled: true, rotatedAt: null, partnerName: "Hospital São Lucas", partnerEmailAvailable: true });
    expect(body.url).toMatch(new RegExp(`^${ORIGIN}/convite/novembro-vermelho\\?c=[A-Za-z0-9_-]{43}$`));
    expect(body.shortCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(body.shortUrl).toBe(`${ORIGIN}/c/${body.shortCode}`);
    const token = tokenOf(body.url);
    expect(row.inviteTokenHash).toBe(hashToken(token));
    expect(row.inviteShortCode).toBe(body.shortCode);
    expect(JSON.stringify(prismaMock.captacaoCampanha.update.mock.calls)).not.toContain(token);
    expect(JSON.stringify(body)).not.toContain(row.inviteTokenHash);
  });

  it("o token é ESTÁVEL entre GETs (recomputado, nada novo gravado)", async () => {
    const first = await (await admin("GET", "/campanhas/1/convite")).json();
    prismaMock.captacaoCampanha.update.mockClear();
    const second = await (await admin("GET", "/campanhas/1/convite")).json();
    expect(second).toEqual(first);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("sem parceiro com e-mail: partnerEmailAvailable=false", async () => {
    prismaMock.captacaoParceiro.findUnique.mockResolvedValue(parceiroRow({ coordinatorEmail: "  " }));
    expect((await (await admin("GET", "/campanhas/1/convite")).json()).partnerEmailAvailable).toBe(false);
  });

  it("origem pública ausente: url/shortUrl nulos (o resto segue)", async () => {
    delete process.env.CAPTACAO_PUBLIC_BASE_URL;
    const body = await (await admin("GET", "/campanhas/1/convite")).json();
    expect(body).toMatchObject({ enabled: true, url: null, shortUrl: null });
    expect(body.shortCode).toBeTruthy();
  });

  it("pepper ausente: 503 (sem fallback inseguro)", async () => {
    delete process.env.CAPTACAO_PEPPER;
    expect((await admin("GET", "/campanhas/1/convite")).status).toBe(503);
  });

  it("pepper trocado: o próximo GET regrava o hash e o link novo funciona (o antigo cai em REPLACED)", async () => {
    const oldUrl = (await (await admin("GET", "/campanhas/1/convite")).json()).url;
    process.env.CAPTACAO_PEPPER = "q".repeat(40);
    const fresh = (await (await admin("GET", "/campanhas/1/convite")).json()).url;
    expect(fresh).not.toBe(oldUrl);
    expect((await (await pub(`/convite/novembro-vermelho?c=${tokenOf(oldUrl)}`)).json()).state).toBe("REPLACED");
    expect((await (await pub(`/convite/novembro-vermelho?c=${tokenOf(fresh)}`)).json()).state).toBe("OK");
  });

  it("colisão do código curto (P2002): tenta outro código", async () => {
    let calls = 0;
    prismaMock.captacaoCampanha.update.mockImplementation(async ({ data }: any) => {
      if (++calls === 1) throw Object.assign(new Error("unique"), { code: "P2002" });
      row = { ...row, ...data };
      return { ...row };
    });
    const res = await admin("GET", "/campanhas/1/convite");
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(rollbacks).toBe(1);
  });
});

describe("auditoria da criação lazy do convite", () => {
  it("o 1º GET cria o convite e audita CREATE_CAMPAIGN_INVITE (só o id da campanha); os GETs seguintes não auditam de novo", async () => {
    expect((await admin("GET", "/campanhas/1/convite")).status).toBe(200);
    expect((await admin("GET", "/campanhas/1/convite")).status).toBe(200);
    const created = auditRows().filter((a: any) => a.action === "CREATE_CAMPAIGN_INVITE");
    expect(created).toEqual([expect.objectContaining({ userId: 42, agendaId: null, agendamentoId: null, details: { campaignId: 1 } })]);
    const leak = JSON.stringify(auditRows());
    expect(leak).not.toContain(row.inviteTokenHash);
    expect(leak).not.toContain(row.inviteShortCode);
  });

  it("é fail-closed: sem trilha, o convite não é criado (rollback)", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    expect((await admin("GET", "/campanhas/1/convite")).status).toBe(500);
    expect(rollbacks).toBe(1);
  });
});

describe("POST /campanhas/:id/convite/novo", () => {
  it("novo token, novo código curto e rotatedAt; o link antigo vira REPLACED e o novo abre; auditoria só com o id", async () => {
    const before = await (await admin("GET", "/campanhas/1/convite")).json();
    const res = await admin("POST", "/campanhas/1/convite/novo");
    expect(res.status).toBe(200);
    const after = await res.json();
    expect(after.rotatedAt).toBe(NOW.toISOString());
    expect(after.url).not.toBe(before.url);
    expect(tokenOf(after.url)).not.toBe(tokenOf(before.url));
    expect(after.shortCode).not.toBe(before.shortCode);
    expect(row.inviteTokenHash).toBe(hashToken(tokenOf(after.url)));

    expect(await (await pub(`/convite/novembro-vermelho?c=${tokenOf(before.url)}`)).json()).toEqual({ state: "REPLACED" });
    expect((await (await pub(`/convite/novembro-vermelho?c=${tokenOf(after.url)}`)).json()).state).toBe("OK");
    // GET depois da troca devolve o MESMO link novo (estável de novo)
    expect(await (await admin("GET", "/campanhas/1/convite")).json()).toEqual(after);

    const audits = auditRows().filter((a: any) => a.action === "ROTATE_CAMPAIGN_INVITE");
    expect(audits).toEqual([expect.objectContaining({ userId: 42, agendaId: null, details: { campaignId: 1 } })]);
    const leak = JSON.stringify(auditRows());
    for (const secret of [tokenOf(before.url), tokenOf(after.url), row.inviteTokenHash, after.shortCode]) expect(leak).not.toContain(secret);
  });

  it("trocar o link limpa o outbox: CAMPAIGN_INVITE da campanha PENDING vira FAILED(INVITE_REPLACED); FAILED/SKIPPED perdem destinatário, assunto e corpo", async () => {
    await admin("GET", "/campanhas/1/convite");
    prismaMock.captacaoEmailOutbox.updateMany.mockClear();
    expect((await admin("POST", "/campanhas/1/convite/novo")).status).toBe(200);
    const calls = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.map((c: any) => c[0]);
    expect(calls[0]).toEqual({ where: { campanhaId: 1, kind: "CAMPAIGN_INVITE", status: "PENDING" }, data: { status: "FAILED", lastError: "INVITE_REPLACED", updatedAt: NOW } });
    expect(calls[1].where).toMatchObject({ campanhaId: 1, kind: "CAMPAIGN_INVITE", status: { in: ["FAILED", "SKIPPED"] } });
    expect(calls[1].data).toEqual({ toEmail: null, subject: null, textBody: null, htmlBody: null, updatedAt: NOW });
    expect(calls).toHaveLength(2);
  });

  it("falha ao limpar o outbox desfaz a troca (mesma transação)", async () => {
    prismaMock.captacaoEmailOutbox.updateMany.mockRejectedValue(new Error("db"));
    expect((await admin("POST", "/campanhas/1/convite/novo")).status).toBe(500);
    expect(rollbacks).toBe(1);
  });

  it("duas trocas no mesmo instante geram tokens diferentes (rotatedAt estritamente crescente)", async () => {
    const a = await (await admin("POST", "/campanhas/1/convite/novo")).json();
    const b = await (await admin("POST", "/campanhas/1/convite/novo")).json();
    expect(new Date(b.rotatedAt).getTime()).toBe(new Date(a.rotatedAt).getTime() + 1);
    expect(tokenOf(b.url)).not.toBe(tokenOf(a.url));
  });

  it("campanha aberta: 409 CAMPAIGN_NOT_CLOSED, sem gravar", async () => {
    row = campanhaRow();
    const res = await admin("POST", "/campanhas/1/convite/novo");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CAMPAIGN_NOT_CLOSED");
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("auditoria é fail-closed: sem trilha, a troca é desfeita (500)", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    expect((await admin("POST", "/campanhas/1/convite/novo")).status).toBe(500);
    expect(rollbacks).toBe(1);
  });
});

describe("POST /campanhas/:id/convite/enviar-email", () => {
  it("enfileira UM e-mail ao coordenador com o link; audita só ids; sem PII no log nem na trilha", async () => {
    const res = await admin("POST", "/campanhas/1/convite/enviar-email");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ queued: true });
    const data = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    // liga o e-mail à campanha (limpeza ao trocar o link/mudar o público e varredura de TTL)
    expect(data).toMatchObject({ agendamentoId: null, campanhaId: 1, kind: "CAMPAIGN_INVITE", status: "PENDING", toEmail: "ana@example.com" });
    const link = (await (await admin("GET", "/campanhas/1/convite")).json()).url;
    expect(data.textBody).toContain(link);
    expect(data.htmlBody).toContain(link);
    expect(data.subject).toBe("Convite - Novembro Vermelho");
    expect(prismaMock.captacaoEmailQuota.create).toHaveBeenCalledTimes(1);
    expect(notifyEmailQueued).toHaveBeenCalledWith(9);
    // rodapé LGPD: canal para corrigir/eliminar o dado de contato do coordenador
    expect(data.textBody).toMatch(/pedir a eliminação desse dado.*encarregado/);
    expect(data.htmlBody).toMatch(/pedir a eliminação desse dado/);
    // o convite é criado no 1º acesso (aqui, o próprio envio): CREATE_CAMPAIGN_INVITE (só ids) e depois SEND_CAMPAIGN_INVITE
    expect(auditRows().map((a: any) => [a.action, a.details])).toEqual([
      ["CREATE_CAMPAIGN_INVITE", { campaignId: 1 }],
      ["SEND_CAMPAIGN_INVITE", { campaignId: 1, partnerId: 5 }],
    ]);
    const logged = JSON.stringify([auditRows(), (console.warn as any).mock.calls, (console.error as any).mock.calls]);
    expect(logged).not.toContain("ana@example.com");
    expect(logged).not.toContain(tokenOf(link));
  });

  it("parceiro sem e-mail: 400 por campo e nada enfileirado", async () => {
    prismaMock.captacaoParceiro.findUnique.mockResolvedValue(parceiroRow({ coordinatorEmail: null }));
    const res = await admin("POST", "/campanhas/1/convite/enviar-email");
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ partnerEmail: expect.any(String) });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("campanha aberta: 409", async () => {
    row = campanhaRow();
    expect((await admin("POST", "/campanhas/1/convite/enviar-email")).status).toBe(409);
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("sem SMTP: 503 MAILER_DISABLED; sem origem pública: 503", async () => {
    setTransport(undefined);
    const noMailer = await admin("POST", "/campanhas/1/convite/enviar-email");
    expect(noMailer.status).toBe(503);
    expect((await noMailer.json()).code).toBe("MAILER_DISABLED");
    setTransport({ send: vi.fn(async () => {}) });
    delete process.env.CAPTACAO_PUBLIC_BASE_URL;
    expect((await admin("POST", "/campanhas/1/convite/enviar-email")).status).toBe(503);
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("teto por destinatário (captacao_email_quota) respeitado: 429, nada enfileirado nem auditado", async () => {
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(5);
    const res = await admin("POST", "/campanhas/1/convite/enviar-email");
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("EMAIL_RECIPIENT_LIMIT");
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    // o envio não é auditado (a criação do convite, que já tinha acontecido, sim)
    expect(auditRows().map((a: any) => a.action)).toEqual(["CREATE_CAMPAIGN_INVITE"]);
  });
});

describe("RBAC no service (defesa em profundidade): atendimento recebe 403 e nada é tocado", () => {
  it.each([
    ["getCampaignInvite", () => invite.getCampaignInvite(1, { userId: 1, now: NOW, level: "atendimento" })],
    ["rotateCampaignInvite", () => invite.rotateCampaignInvite(1, { userId: 1, now: NOW, level: "atendimento" })],
    ["sendCampaignInviteEmail", () => invite.sendCampaignInviteEmail(1, { userId: 1, now: NOW, level: "atendimento" })],
  ])("%s", async (_n, run) => {
    await expect(run()).rejects.toMatchObject({ status: 403, code: "MANAGEMENT_ONLY" });
    expect(prismaMock.captacaoCampanha.findUnique).not.toHaveBeenCalled();
  });
});

describe("GET /convite/:slug?c= (público)", () => {
  const tokenNow = async () => tokenOf((await (await admin("GET", "/campanhas/1/convite")).json()).url);
  const agendaOfCampaign = () => ({ ...agendaRow({ campanhaId: 1, campanha: row }), description: null });

  it("OK: whitelist da campanha + agendas no formato da vitrine; nada interno vaza", async () => {
    row = { ...row, partner: { id: 5, name: "Hospital São Lucas", active: true, logoUrl: "https://cdn.example/logo.png", coordinatorEmail: "ana@example.com" }, bookingClosesAt: new Date("2026-11-20T15:00:00Z") };
    const token = await tokenNow();
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([agendaOfCampaign()]);
    const res = await pub(`/convite/novembro-vermelho?c=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const body = await res.json();
    expect(body).toEqual({
      state: "OK",
      campaign: {
        nome: "Novembro Vermelho",
        slug: "novembro-vermelho",
        tipoAcao: "Mutirão",
        periodo: { startsOn: "2026-11-01", endsOn: "2026-11-30" },
        inscricaoAte: "2026-11-20T15:00:00.000Z",
        faixaEtaria: { min: 18, max: 60, acceptsMinors: false },
        textoPublico: "Doe sangue, salve vidas",
        orientacoes: "Hidrate-se",
        parceiro: { nome: "Hospital São Lucas", logoUrl: "https://cdn.example/logo.png" },
      },
      agendas: [{ slug: "doacao-sangue", name: "Doação de sangue", description: null, availableSlots: expect.objectContaining({ available: expect.any(Number), total: expect.any(Number) }), category: { name: "Mutirão", description: "x", campaign: true }, unit: { id: 1, name: "Hemocentro" }, service: { id: 2, name: "Doação" } }],
    });
    const json = JSON.stringify(body);
    for (const leak of ["ana@example.com", "coordinator", "goalDonors", "budget", "internalNotes", "nota interna", "campaignCode", "NV-2026", "inviteTokenHash", row.inviteTokenHash, row.inviteShortCode]) {
      expect(json, leak).not.toContain(leak);
    }
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toMatchObject({ status: "ACTIVE", campanhaId: 1 });
  });

  it("agenda da campanha fora da oferta (rascunho do consentimento etc.) não aparece; sem agendas => lista vazia", async () => {
    const token = await tokenNow();
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...agendaOfCampaign(), publishedQuestionnaireId: 10 }]);
    expect((await (await pub(`/convite/novembro-vermelho?c=${token}`)).json()).agendas).toHaveLength(1);
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
    expect((await (await pub(`/convite/novembro-vermelho?c=${token}`)).json()).agendas).toEqual([]);
  });

  it("SEM ENUMERAÇÃO: slug inexistente, token errado/mal formado/ausente, campanha aberta e slug lixo => a MESMA resposta (REPLACED, 200)", async () => {
    const good = await tokenNow();
    const wrongToken = good.slice(0, -1) + (good.endsWith("A") ? "B" : "A");
    const results: Array<[number, unknown]> = [];
    const collect = async (path: string) => {
      const res = await pub(path);
      results.push([res.status, await res.json()]);
    };
    await collect(`/convite/novembro-vermelho?c=${wrongToken}`);
    await collect(`/convite/novembro-vermelho?c=curto`);
    await collect(`/convite/novembro-vermelho`);
    await collect(`/convite/novembro-vermelho?c=`);
    await collect(`/convite/nao-existe?c=${good}`);
    await collect(`/convite/..%2Fetc?c=${good}`);
    await collect(`/convite/${"a".repeat(200)}?c=${good}`);
    row = { ...row, audienceKind: "ABERTO" }; // campanha aberta, ainda com o hash antigo gravado
    await collect(`/convite/novembro-vermelho?c=${good}`);
    for (const r of results) expect(r).toEqual([200, { state: "REPLACED" }]);
  });

  it("campanha sem convite gerado: REPLACED (hash nulo nunca casa, nem com token vazio)", async () => {
    expect(row.inviteTokenHash).toBeNull();
    expect(await (await pub(`/convite/novembro-vermelho?c=${"A".repeat(43)}`)).json()).toEqual({ state: "REPLACED" });
  });

  it.each([
    ["PAUSED", { status: "PAUSED" }],
    ["DRAFT", { status: "DRAFT" }],
    ["CANCELLED", { status: "CANCELLED" }],
    ["fim do período passado", { endsOn: new Date("2026-11-01T00:00:00Z") }],
    ["antes do início", { startsOn: new Date("2026-11-10T00:00:00Z") }],
    ["janela de inscrição ainda não abriu", { bookingOpensAt: new Date("2026-11-02T12:00:00.001Z") }],
    ["janela de inscrição já fechou", { bookingClosesAt: new Date("2026-11-02T11:59:59.999Z") }],
  ])("token válido com a campanha %s: CLOSED (sem dados da campanha)", async (_l, over) => {
    const token = await tokenNow();
    row = { ...row, ...over };
    expect(await (await pub(`/convite/novembro-vermelho?c=${token}`)).json()).toEqual({ state: "CLOSED" });
  });

  it("CLOSED só para quem tem o token vigente: token errado numa campanha encerrada continua REPLACED", async () => {
    await tokenNow();
    row = { ...row, status: "PAUSED" };
    expect(await (await pub(`/convite/novembro-vermelho?c=${"B".repeat(43)}`)).json()).toEqual({ state: "REPLACED" });
  });

  it("janela de inscrição: aberta no último instante válido", async () => {
    const token = await tokenNow();
    row = { ...row, bookingClosesAt: NOW, bookingOpensAt: NOW };
    expect((await (await pub(`/convite/novembro-vermelho?c=${token}`)).json()).state).toBe("OK");
  });

  it("rate limit por rede: 429 depois de 60 consultas", async () => {
    let last = 200;
    for (let i = 0; i < 61; i++) last = (await pub(`/convite/novembro-vermelho?c=x`)).status;
    expect(last).toBe(429);
  });
});

describe("GET /convite-curto/:code (público)", () => {
  it("resolve { slug, token } e o token abre a página; troca de link invalida o código antigo (404)", async () => {
    const dto = await (await admin("GET", "/campanhas/1/convite")).json();
    const res = await pub(`/convite-curto/${dto.shortCode}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ empresa: "padrao", slug: "novembro-vermelho", token: tokenOf(dto.url) });
    // Link já emitido (sem a empresa na URL): o código curto resolve a empresa pelo próprio registro.
    const legacy = await app().request(`${PUBLIC_MOUNT}/convite-curto/${dto.shortCode}`, { headers: { "x-forwarded-for": ip } });
    expect(legacy.status).toBe(200);
    expect((await legacy.json()).empresa).toBe("padrao");
    await admin("POST", "/campanhas/1/convite/novo");
    expect((await pub(`/convite-curto/${dto.shortCode}`)).status).toBe(404);
  });

  it("código inexistente, mal formado (ambíguo/minúsculo/curto), campanha aberta e hash defasado: 404 com o MESMO corpo", async () => {
    const dto = await (await admin("GET", "/campanhas/1/convite")).json();
    const bodies: unknown[] = [];
    for (const code of ["ZZZZZZZZ", "abcdefgh", "ABCDEFG", "ABCDEFGHJ", "0O1IABCD"]) {
      const res = await pub(`/convite-curto/${code}`);
      expect(res.status, code).toBe(404);
      bodies.push(await res.json());
    }
    row = { ...row, audienceKind: "ABERTO" };
    const open = await pub(`/convite-curto/${dto.shortCode}`);
    expect(open.status).toBe(404);
    bodies.push(await open.json());
    row = { ...row, audienceKind: "FECHADO_PARCEIRO", inviteTokenHash: "f".repeat(64) };
    const stale = await pub(`/convite-curto/${dto.shortCode}`);
    expect(stale.status).toBe(404);
    bodies.push(await stale.json());
    for (const b of bodies) expect(b).toEqual(bodies[0]);
  });

  it("rate limit próprio (20 por rede): 429 depois do teto", async () => {
    let last = 404;
    for (let i = 0; i < 21; i++) last = (await pub(`/convite-curto/ZZZZZZZZ`)).status;
    expect(last).toBe(429);
  });
});

describe("campanha FECHADA: vitrine e agendamento exigem o convite", () => {
  const campaignGate = () => ({
    id: 1,
    audienceKind: "FECHADO_PARCEIRO",
    inviteTokenHash: row.inviteTokenHash,
    inviteRotatedAt: row.inviteRotatedAt,
    name: row.name,
    publicText: row.publicText,
    status: "ACTIVE",
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    bookingOpensAt: null,
    bookingClosesAt: null,
  });
  let token = "";

  beforeEach(async () => {
    token = tokenOf((await (await admin("GET", "/campanhas/1/convite")).json()).url);
    const agenda = agendaRow({ campanhaId: 1, campanha: campaignGate() });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agenda);
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...agenda, description: null }]);
    prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
  });

  it("não aparece na vitrine nem nos filtros", async () => {
    expect(await (await pub("/agendas")).json()).toEqual({ agendas: [], nextCursor: null });
    expect(await (await pub("/filtros")).json()).toEqual({ services: [], units: [] });
  });

  it("página da agenda: 404 sem token ou com token errado; 200 com o token vigente (?c=)", async () => {
    expect((await pub("/agendas/doacao-sangue")).status).toBe(404);
    expect((await pub(`/agendas/doacao-sangue?c=${"B".repeat(43)}`)).status).toBe(404);
    const ok = await pub(`/agendas/doacao-sangue?c=${token}`);
    expect(ok.status).toBe(200);
    const json = JSON.stringify(await ok.json());
    expect(json).not.toContain("inviteTokenHash");
    expect(json).not.toContain(row.inviteTokenHash);
  });

  it("disponibilidade: 404 sem token; 200 com token; nunca vai para o cache compartilhado", async () => {
    const q = "from=2026-11-03&to=2026-11-03";
    expect((await pub(`/agendas/doacao-sangue/disponibilidade?${q}`)).status).toBe(404);
    expect((await pub(`/agendas/doacao-sangue/disponibilidade?${q}&c=${token}`)).status).toBe(200);
    expect((await pub(`/agendas/doacao-sangue/disponibilidade?${q}`)).status).toBe(404);
  });

  it("POST sem inviteToken: 404 genérico e NADA gravado; com token errado ou de campo não-string: idem", async () => {
    for (const inviteToken of [undefined, "B".repeat(43), "curto", 123, null, { a: 1 }]) {
      const res = await book(appointmentBody(inviteToken === undefined ? {} : { inviteToken }));
      expect(res.status, String(inviteToken)).toBe(404);
    }
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("POST com o token vigente: 201", async () => {
    const res = await book(appointmentBody({ inviteToken: token }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create).toHaveBeenCalledTimes(1);
    // o token do convite não é gravado no agendamento
    expect(JSON.stringify(prismaMock.captacaoAgendamento.create.mock.calls)).not.toContain(token);
  });

  it("depois de 'Gerar novo link' o token antigo não agenda mais (404)", async () => {
    await admin("POST", "/campanhas/1/convite/novo");
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha: campaignGate() }));
    expect((await book(appointmentBody({ inviteToken: token }))).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("troca do link ENTRE a validação e o commit: o gate sob o lock barra (404) e nada é gravado", async () => {
    const stale = agendaRow({ campanhaId: 1, campanha: campaignGate() });
    const rotated = agendaRow({ campanhaId: 1, campanha: { ...campaignGate(), inviteRotatedAt: new Date(NOW.getTime() + 1) } });
    // 1ª leitura (validação) vê o instante de troca antigo; a releitura sob o lock (findUnique por id) já vê o novo (token esperado muda)
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(stale).mockResolvedValue(rotated);
    expect((await book(appointmentBody({ inviteToken: token }))).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("PEPPER trocado invalida o convite: token antigo => 404 na página, na disponibilidade e no POST; REPLACED no convite; link curto 404", async () => {
    const code = row.inviteShortCode;
    // antes da troca tudo abre
    expect((await pub(`/agendas/doacao-sangue?c=${token}`)).status).toBe(200);
    expect((await pub(`/convite-curto/${code}`)).status).toBe(200);
    process.env.CAPTACAO_PEPPER = `${PEPPER}-trocado-por-outro-segredo`;
    expect((await pub(`/agendas/doacao-sangue?c=${token}`)).status).toBe(404);
    expect((await pub(`/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03&c=${token}`)).status).toBe(404);
    expect(await (await pub(`/convite/novembro-vermelho?c=${token}`)).json()).toEqual({ state: "REPLACED" });
    expect((await book(appointmentBody({ inviteToken: token }))).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    // link curto: o hash guardado (pepper antigo) não bate com o token derivado do pepper novo => 404 genérico
    expect((await pub(`/convite-curto/${code}`)).status).toBe(404);
    // o gestor reabre o convite: hash regravado (sem nova auditoria de criação) e o link NOVO funciona; o antigo segue morto
    const fresh = await (await admin("GET", "/campanhas/1/convite")).json();
    expect(tokenOf(fresh.url)).not.toBe(token);
    expect(auditRows().filter((a: any) => a.action === "CREATE_CAMPAIGN_INVITE")).toHaveLength(1);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha: campaignGate() }));
    expect((await pub(`/agendas/doacao-sangue?c=${tokenOf(fresh.url)}`)).status).toBe(200);
    expect((await pub(`/agendas/doacao-sangue?c=${token}`)).status).toBe(404);
    expect((await pub(`/convite-curto/${code}`)).status).toBe(200);
  });

  it("o hash do banco NÃO é fonte de verdade: token forjado com hash igual ao guardado não abre (a validação recalcula o esperado)", async () => {
    const forged = "B".repeat(43);
    row = { ...row, inviteTokenHash: hashToken(forged) };
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha: campaignGate() }));
    expect((await pub(`/agendas/doacao-sangue?c=${forged}`)).status).toBe(404);
    expect(await (await pub(`/convite/novembro-vermelho?c=${forged}`)).json()).toEqual({ state: "REPLACED" });
    expect((await book(appointmentBody({ inviteToken: forged }))).status).toBe(404);
  });

  it("convite ainda não criado (sem hash gravado): nem o token derivado abre (sem enumeração)", async () => {
    row = { ...row, inviteTokenHash: null };
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha: campaignGate() }));
    expect((await pub(`/agendas/doacao-sangue?c=${token}`)).status).toBe(404);
    expect(await (await pub(`/convite/novembro-vermelho?c=${token}`)).json()).toEqual({ state: "REPLACED" });
  });

  it("campanha fechada fora do ar (PAUSED) continua 404 mesmo com o token", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha: { ...campaignGate(), status: "PAUSED" } }));
    expect((await pub(`/agendas/doacao-sangue?c=${token}`)).status).toBe(404);
    expect((await book(appointmentBody({ inviteToken: token }))).status).toBe(404);
  });

  it("campanha ABERTA segue sem exigir nada (regressão)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha: { ...campaignGate(), audienceKind: "ABERTO" } }));
    expect((await pub("/agendas/doacao-sangue")).status).toBe(200);
    expect((await book(appointmentBody())).status).toBe(201);
  });
});

describe("mudar o público da campanha zera o convite", () => {
  it("aberto <-> fechado grava hash/código nulos e avança invite_rotated_at (o link antigo não ressuscita)", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue({ id: 2, nome: "Mutirão", nomeKey: "mutirao", ativo: true });
    const old = await (await admin("GET", "/campanhas/1/convite")).json();
    prismaMock.captacaoCampanha.update.mockClear();
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([]);
    const res = await app().request(`${ADMIN}/campanhas/1`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ audienceKind: "ABERTO", partnerId: null }) });
    expect(res.status).toBe(200);
    const data = prismaMock.captacaoCampanha.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ audienceKind: "ABERTO", inviteTokenHash: null, inviteShortCode: null });
    expect(data.inviteRotatedAt.getTime()).toBe(NOW.getTime());
    // e-mails de convite que ainda não saíram levam o token morto: PENDING => FAILED(AUDIENCE_CHANGED) + conteúdo apagado
    const outboxCalls = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.map((c: any) => c[0]);
    expect(outboxCalls[0]).toMatchObject({ where: { campanhaId: 1, kind: "CAMPAIGN_INVITE", status: "PENDING" }, data: { status: "FAILED", lastError: "AUDIENCE_CHANGED" } });
    expect(outboxCalls[1].data).toMatchObject({ toEmail: null, subject: null, textBody: null, htmlBody: null });
    // volta a fechado: o convite é regenerado e o token é OUTRO
    row = { ...row, audienceKind: "FECHADO_PARCEIRO" };
    const back = await (await admin("GET", "/campanhas/1/convite")).json();
    expect(tokenOf(back.url)).not.toBe(tokenOf(old.url));
  });
});
