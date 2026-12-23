import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import { NOTIFICACAO_CONFIG_DEFAULTS } from "../domain/notificacaoInterna.ts";

const prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const m = vi.hoisted(() => ({
  config: { get: vi.fn(), save: vi.fn() },
  dest: { addMany: vi.fn(), existing: vi.fn(), list: vi.fn(), remove: vi.fn(), update: vi.fn(), companyUsers: vi.fn(), nomeDe: vi.fn() },
  outbox: { history: vi.fn(), requeueFailed: vi.fn(), findStatus: vi.fn() },
  audit: vi.fn(),
  aoLigar: vi.fn(),
  estoque: vi.fn(),
  vitrine: vi.fn(),
}));
vi.mock("./notificacaoAoLigar.ts", () => ({ avisarCriticosAoLigar: m.aoLigar }));
vi.mock("../infra/CaptacaoNotificacaoInterna.ts", () => ({
  CaptacaoNotificacaoConfigModel: m.config,
  CaptacaoNotificacaoDestinatarioModel: m.dest,
  CaptacaoNotificacaoOutboxModel: m.outbox,
}));
vi.mock("../infra/hemovida/estoqueQuery.ts", () => ({ queryEstoque: m.estoque }));
vi.mock("../infra/hemovida/linkAgendamentoReal.ts", () => ({ linkAgendamentoReal: { vitrine: m.vitrine } }));
vi.mock("../../../platform/tenant/tenantContext.ts", async (original) => ({ ...(await original<object>()), currentEmpresaId: () => 1 }));
vi.mock("./captacaoAudit.ts", () => ({ audit: m.audit }));

const svc = await import("./captacaoNotificacaoAdmin.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");

const actor = { userId: 7, now: new Date("2026-12-17T12:00:00Z") };
const stored = { ...NOTIFICACAO_CONFIG_DEFAULTS, updatedAt: "2026-12-01T00:00:00.000Z" };
const estoqueRow = (grupoabo: string, fatorrh: string, situacao: string) => ({ grupoabo, fatorrh, estoque: 4, minimo: 10, ideal: 30, situacao, updated: null });

beforeEach(() => {
  vi.resetAllMocks();
  m.config.get.mockResolvedValue(stored);
  m.dest.addMany.mockImplementation(async (rs: unknown[]) => rs.length);
  m.dest.nomeDe.mockResolvedValue(null);
  m.dest.existing.mockResolvedValue(new Set());
  m.estoque.mockResolvedValue([estoqueRow("B", "n", "CRITICO"), estoqueRow("A", "p", "IDEAL")]);
  m.vitrine.mockResolvedValue("https://sga.example/#/agendar?empresa=padrao");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  setTransport(undefined);
  vi.restoreAllMocks();
});

describe("updateConfig", () => {
  it("valida (400 com campos), grava e audita só os NOMES dos campos alterados", async () => {
    await expect(svc.updateConfig({ ...NOTIFICACAO_CONFIG_DEFAULTS, batchSize: 0 }, actor)).rejects.toMatchObject({ status: 400, fields: { batchSize: expect.any(String) } });
    await svc.updateConfig({ ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: true }, actor);
    expect(m.config.save).toHaveBeenCalledTimes(1);
    expect(m.audit).toHaveBeenCalledWith("UPDATE_NOTIFICATION_CONFIG", 7, actor.now, [{ details: { fields: ["enabled"] } }], expect.anything());
  });
  it("ao LIGAR (desligado -> ligado) avisa os tipos críticos agora; ligado -> ligado ou desligar não", async () => {
    await svc.updateConfig({ ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: true }, actor);
    expect(m.aoLigar).toHaveBeenCalledTimes(1);
    expect(m.aoLigar).toHaveBeenCalledWith(actor.now);
    m.aoLigar.mockClear();
    m.config.get.mockResolvedValue({ ...stored, enabled: true });
    await svc.updateConfig({ ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: true, batchSize: 10 }, actor);
    await svc.updateConfig({ ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: false }, actor);
    expect(m.aoLigar).not.toHaveBeenCalled();
  });
  it("sem mudança não grava nem audita", async () => {
    await svc.updateConfig({ ...NOTIFICACAO_CONFIG_DEFAULTS }, actor);
    expect(m.config.save).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe("addRecipients", () => {
  it("aceita { email, nome }: normaliza o nome, o repetido herda o nome e ele nunca vai para a auditoria", async () => {
    const r = await svc.addRecipients({ emails: [{ email: "Ana@X.com", nome: "  Ana   Souza\n" }, "bob@x.com", { email: "bob@x.com", nome: "Bob" }, { email: "cy@x.com", nome: "   " }] }, actor);
    expect(m.dest.addMany).toHaveBeenCalledWith([{ email: "ana@x.com", nome: "Ana Souza" }, { email: "bob@x.com", nome: "Bob" }, { email: "cy@x.com", nome: null }], "MANUAL", 7, expect.anything());
    expect(r.accepted).toBe(3);
    expect(JSON.stringify(m.audit.mock.calls)).not.toMatch(/Ana|Bob|@/);
  });
  it("normaliza, remove repetidos, conta rejeitados; nunca audita e-mails", async () => {
    const r = await svc.addRecipients({ emails: ["Ana@X.com", "ana@x.com", "ruim", "bob@x.com"] }, actor);
    expect(m.dest.addMany).toHaveBeenCalledWith([{ email: "ana@x.com", nome: null }, { email: "bob@x.com", nome: null }], "MANUAL", 7, expect.anything());
    expect(r).toEqual({ accepted: 2, duplicates: 1, rejected: 1 });
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain("@");
  });
  it("lista sem nenhum válido => 400", async () => {
    await expect(svc.addRecipients({ emails: ["x"] }, actor)).rejects.toMatchObject({ status: 400 });
  });
});

describe("importCsv", () => {
  const csv = "email\na@x.com\nb@x.com\nA@x.com\nlixo\nc@x.com";
  it("prévia: resume sem gravar (inclui os já cadastrados e os números de linha)", async () => {
    m.dest.existing.mockResolvedValue(new Set(["b@x.com"]));
    const r = await svc.importCsv({ csv, modo: "previa" }, actor);
    expect(m.dest.addMany).not.toHaveBeenCalled();
    expect(r).toMatchObject({ gravado: false, accepted: 2, duplicates: { lines: [4], alreadyRegistered: 1 }, rejected: [{ line: 5, reason: "INVALID_EMAIL" }], totalLines: 5 });
  });
  it("confirmar: grava só os novos e audita com contagem", async () => {
    m.dest.existing.mockResolvedValue(new Set(["b@x.com"]));
    const r = await svc.importCsv({ csv, modo: "confirmar" }, actor);
    expect(m.dest.addMany).toHaveBeenCalledWith([{ email: "a@x.com", nome: null }, { email: "c@x.com", nome: null }], "CSV", 7, expect.anything());
    expect(r).toMatchObject({ gravado: true, accepted: 2 });
    expect(m.audit).toHaveBeenCalledWith("ADD_NOTIFICATION_RECIPIENTS", 7, actor.now, [{ details: { source: "CSV", count: 2 } }], expect.anything());
  });
  it("vazio => 400; modo inválido => 400", async () => {
    await expect(svc.importCsv({ csv: "\n\n", modo: "previa" }, actor)).rejects.toMatchObject({ status: 400 });
    await expect(svc.importCsv({ csv, modo: "talvez" }, actor)).rejects.toMatchObject({ status: 400 });
  });
});

describe("importUsers", () => {
  it("usa e-mail e nome dos usuários da empresa (filtro de admins repassado)", async () => {
    m.dest.companyUsers.mockResolvedValue([{ email: "adm@x.com", nome: "Adm Silva" }, { email: "adm@x.com", nome: "Adm Silva" }]);
    const r = await svc.importUsers({ somenteAdmins: true }, actor);
    expect(m.dest.companyUsers).toHaveBeenCalledWith(true);
    expect(m.dest.addMany).toHaveBeenCalledWith([{ email: "adm@x.com", nome: "Adm Silva" }], "USER", 7, expect.anything());
    expect(r.accepted).toBe(1);
  });
});

describe("sendTest", () => {
  it("sem SMTP no sistema => 503 MAILER_DISABLED", async () => {
    setTransport(null);
    await expect(svc.sendTest({ email: "a@x.com" }, actor)).rejects.toMatchObject({ status: 503, code: "MAILER_DISABLED" });
  });
  it("envia com o estoque REAL lido na hora (nada fictício), marcado [TESTE], com as imagens vindas do site", async () => {
    vi.stubEnv("CAPTACAO_PUBLIC_BASE_URL", "https://sga.example/#/agendar/consulta/{token}");
    const send = vi.fn(async () => {});
    setTransport({ send });
    expect(await svc.sendTest({ email: "A@x.com" }, actor)).toEqual({ sent: true });
    vi.unstubAllEnvs();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "a@x.com", subject: "[TESTE] Alerta: estoque de sangue B- em nível Crítico" }));
    expect(m.estoque).toHaveBeenCalledWith(1, true);
    const msg = (send.mock.calls as unknown as Array<[{ text: string; html: string }]>)[0]![0];
    expect(msg.text).toContain("B-: Crítico");
    expect(msg.text).toContain("A+: Adequado");
    expect(msg.text).toContain("O-: Sem dados");
    expect(msg.html).toContain("https://sga.example/#/agendar?empresa=padrao");
    expect(msg.html).toContain('src="https://sga.example/assets/email-hemose/arte-topo.jpg"');
  });
  it("nenhum tipo crítico agora: envia mesmo assim, sem alerta no assunto", async () => {
    m.estoque.mockResolvedValue([estoqueRow("A", "p", "IDEAL")]);
    const send = vi.fn(async () => {});
    setTransport({ send });
    await svc.sendTest({ email: "a@x.com" }, actor);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ subject: "[TESTE] Estoque de sangue do HEMOSE" }));
  });
  it("estoque fora do ar ou vazio => 503 e nada é enviado", async () => {
    const send = vi.fn(async () => {});
    setTransport({ send });
    m.estoque.mockRejectedValueOnce(new Error("sqlserver fora"));
    await expect(svc.sendTest({ email: "a@x.com" }, actor)).rejects.toMatchObject({ status: 503, code: "ESTOQUE_INDISPONIVEL" });
    m.estoque.mockResolvedValueOnce([]);
    await expect(svc.sendTest({ email: "a@x.com" }, actor)).rejects.toMatchObject({ status: 503, code: "ESTOQUE_INDISPONIVEL" });
    expect(send).not.toHaveBeenCalled();
  });
  it("o e-mail de teste abre com o nome cadastrado do endereço", async () => {
    m.dest.nomeDe.mockResolvedValue("Ana Souza");
    const send = vi.fn(async () => {});
    setTransport({ send });
    await svc.sendTest({ email: "A@x.com" }, actor);
    expect(m.dest.nomeDe).toHaveBeenCalledWith("a@x.com");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Olá, Ana Souza!") }));
  });
  it("endereço inválido => 400; falha do SMTP => 502 só com código", async () => {
    setTransport({ send: vi.fn(async () => { throw Object.assign(new Error("segredo@x.com"), { code: "EAUTH" }); }) });
    await expect(svc.sendTest({ email: "x" }, actor)).rejects.toMatchObject({ status: 400 });
    const err = await svc.sendTest({ email: "a@x.com" }, actor).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "SEND_FAILED" });
    expect(JSON.stringify(err)).not.toContain("segredo@x.com");
  });
});

describe("updateRecipient", () => {
  it("altera o nome (normalizado) e/ou o opt-out; vazio limpa; inexistente => 404; corpo vazio => 400", async () => {
    m.dest.update.mockResolvedValue({ optOut: false, nome: "Ana Souza" });
    expect(await svc.updateRecipient(3, { nome: "  Ana   Souza " })).toEqual({ id: 3, optOut: false, nome: "Ana Souza" });
    expect(m.dest.update).toHaveBeenLastCalledWith(3, { nome: "Ana Souza" });
    await svc.updateRecipient(3, { nome: "   ", optOut: true });
    expect(m.dest.update).toHaveBeenLastCalledWith(3, { nome: null, optOut: true });
    await svc.updateRecipient(3, { optOut: true });
    expect(m.dest.update).toHaveBeenLastCalledWith(3, { optOut: true });
    m.dest.update.mockResolvedValue(null);
    await expect(svc.updateRecipient(9, { optOut: true })).rejects.toMatchObject({ status: 404 });
    await expect(svc.updateRecipient(3, {})).rejects.toMatchObject({ status: 400 });
  });
});

describe("history e resend", () => {
  it("histórico devolve só o destinatário mascarado", async () => {
    m.outbox.history.mockResolvedValue({ total: 1, items: [{ id: 1, kind: "ESTOQUE_CRITICO", status: "FAILED", toMasked: "a***@x.com", attempts: 5, lastError: "EAUTH 535", nextAttemptAt: actor.now, sentAt: null, createdAt: actor.now }] });
    const r = await svc.history({ page: "1", pageSize: "10", status: "FAILED" });
    expect(m.outbox.history).toHaveBeenCalledWith(1, 10, "FAILED");
    expect(r.items[0]).toMatchObject({ to: "a***@x.com", lastError: "EAUTH 535", attempts: 5 });
    expect(r.items[0]).not.toHaveProperty("toEmail");
  });
  it("reenviar FAILED; não-FAILED => 409; inexistente => 404", async () => {
    setTransport({ send: vi.fn() });
    m.outbox.requeueFailed.mockResolvedValueOnce(true);
    expect(await svc.resend(1, actor)).toEqual({ id: 1, status: "PENDING" });
    m.outbox.requeueFailed.mockResolvedValue(false);
    m.outbox.findStatus.mockResolvedValueOnce({ id: 2, status: "SENT" });
    await expect(svc.resend(2, actor)).rejects.toMatchObject({ status: 409, code: "INVALID_TRANSITION" });
    m.outbox.findStatus.mockResolvedValueOnce(null);
    await expect(svc.resend(3, actor)).rejects.toMatchObject({ status: 404 });
  });
});
