import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import { WHATSAPP_CONFIG_DEFAULTS } from "../domain/notificacaoWhatsapp.ts";

const prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const m = vi.hoisted(() => ({
  config: { get: vi.fn(), save: vi.fn() },
  dest: { addMany: vi.fn(), existing: vi.fn(), list: vi.fn(), remove: vi.fn(), update: vi.fn(), nomeDe: vi.fn() },
  outbox: { history: vi.fn(), requeueFailed: vi.fn(), findStatus: vi.fn() },
  audit: vi.fn(),
  aoLigarWa: vi.fn(),
}));
vi.mock("./notificacaoAoLigar.ts", () => ({ avisarCriticosAoLigar: vi.fn(), avisarCriticosWhatsappAoLigar: m.aoLigarWa }));
vi.mock("../infra/CaptacaoNotificacaoWhatsapp.ts", () => ({
  CaptacaoNotificacaoWhatsappConfigModel: m.config,
  CaptacaoNotificacaoWhatsappDestinatarioModel: m.dest,
}));
vi.mock("../infra/CaptacaoNotificacaoWhatsappOutbox.ts", () => ({ CaptacaoNotificacaoWhatsappOutboxModel: m.outbox }));
vi.mock("./captacaoAudit.ts", () => ({ audit: m.audit }));

const svc = await import("./captacaoNotificacaoWhatsappAdmin.ts");
const { setWhatsAppTransport } = await import("../../../platform/whatsapp/whatsapp.ts");

const actor = { userId: 7, now: new Date("2026-12-17T12:00:00Z") };
const stored = { ...WHATSAPP_CONFIG_DEFAULTS, updatedAt: "2026-12-01T00:00:00.000Z" };

beforeEach(() => {
  vi.resetAllMocks();
  m.config.get.mockResolvedValue(stored);
  m.dest.addMany.mockImplementation(async (rs: unknown[]) => rs.length);
  m.dest.nomeDe.mockResolvedValue(null);
  m.dest.existing.mockResolvedValue(new Set());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  setWhatsAppTransport(undefined);
  vi.restoreAllMocks();
});

describe("getStatus", () => {
  it("só diz se a Evolution está configurada (sem URL, chave ou instância)", () => {
    setWhatsAppTransport({ send: vi.fn() });
    expect(svc.getStatus()).toEqual({ configured: true });
    setWhatsAppTransport(null);
    expect(svc.getStatus()).toEqual({ configured: false });
  });
});

describe("updateConfig", () => {
  it("valida (400 com campos; variável desconhecida), grava e audita só os NOMES dos campos alterados", async () => {
    await expect(svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS, batchSize: 101 }, actor)).rejects.toMatchObject({ status: 400, fields: { batchSize: expect.any(String) } });
    await expect(svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS, body: "Oi {{nome}}" }, actor)).rejects.toMatchObject({ status: 400, fields: { body: expect.any(String) } });
    await svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS, enabled: true }, actor);
    expect(m.config.save).toHaveBeenCalledTimes(1);
    expect(m.audit).toHaveBeenCalledWith("UPDATE_WHATSAPP_NOTIFICATION_CONFIG", 7, actor.now, [{ details: { fields: ["enabled"] } }], expect.anything());
  });
  it("ao LIGAR (desligado -> ligado) avisa os tipos críticos agora; ligado -> ligado ou desligar não", async () => {
    await svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS, enabled: true }, actor);
    expect(m.aoLigarWa).toHaveBeenCalledWith(actor.now);
    m.aoLigarWa.mockClear();
    m.config.get.mockResolvedValue({ ...stored, enabled: true });
    await svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS, enabled: true, batchSize: 5 }, actor);
    await svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS, enabled: false }, actor);
    expect(m.aoLigarWa).not.toHaveBeenCalled();
  });
  it("sem mudança não grava nem audita", async () => {
    await svc.updateConfig({ ...WHATSAPP_CONFIG_DEFAULTS }, actor);
    expect(m.config.save).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe("addRecipients", () => {
  it("normaliza telefones e nomes, o repetido herda o nome e nada pessoal vai para a auditoria", async () => {
    const r = await svc.addRecipients({ telefones: [{ telefone: "(82) 99999-8888", nome: "  Ana   Souza\n" }, "82988887777", { telefone: "82988887777", nome: "Bob" }, "ruim", "5582999998888"] }, actor);
    expect(m.dest.addMany).toHaveBeenCalledWith([{ telefone: "5582999998888", nome: "Ana Souza" }, { telefone: "5582988887777", nome: "Bob" }], "MANUAL", 7, expect.anything());
    expect(r).toEqual({ accepted: 2, duplicates: 2, rejected: 1 });
    expect(JSON.stringify(m.audit.mock.calls)).not.toMatch(/Ana|Bob|5582/);
  });
  it("nenhum válido => 400", async () => {
    await expect(svc.addRecipients({ telefones: ["x", "82 3333-4444"] }, actor)).rejects.toMatchObject({ status: 400 });
  });
});

describe("importCsv", () => {
  const csv = "nome,telefone\nAna,82999998888\nBob,82988887777\nAna 2,(82) 99999-8888\nLixo,123\nCy,82977776666";
  it("prévia: resume sem gravar (já cadastrados, duplicados e rejeitados com a linha)", async () => {
    m.dest.existing.mockResolvedValue(new Set(["5582988887777"]));
    const r = await svc.importCsv({ csv, modo: "previa" }, actor);
    expect(m.dest.addMany).not.toHaveBeenCalled();
    expect(r).toMatchObject({ gravado: false, accepted: 2, duplicates: { lines: [4], alreadyRegistered: 1 }, rejected: [{ line: 5, reason: "INVALID_PHONE" }], totalLines: 5 });
  });
  it("confirmar: grava só os novos (com nome) e audita só com contagem", async () => {
    m.dest.existing.mockResolvedValue(new Set(["5582988887777"]));
    const r = await svc.importCsv({ csv, modo: "confirmar" }, actor);
    expect(m.dest.addMany).toHaveBeenCalledWith([{ telefone: "5582999998888", nome: "Ana" }, { telefone: "5582977776666", nome: "Cy" }], "CSV", 7, expect.anything());
    expect(r).toMatchObject({ gravado: true, accepted: 2 });
    expect(m.audit).toHaveBeenCalledWith("ADD_WHATSAPP_NOTIFICATION_RECIPIENTS", 7, actor.now, [{ details: { source: "CSV", count: 2 } }], expect.anything());
  });
  it("vazio => 400; modo inválido => 400; mais de 2000 linhas => TOO_MANY_ROWS", async () => {
    await expect(svc.importCsv({ csv: "\n\n", modo: "previa" }, actor)).rejects.toMatchObject({ status: 400 });
    await expect(svc.importCsv({ csv, modo: "talvez" }, actor)).rejects.toMatchObject({ status: 400 });
    const grande = Array.from({ length: 2001 }, (_, i) => `8299${String(i).padStart(7, "0")}`).join("\n");
    const r = await svc.importCsv({ csv: grande, modo: "previa" }, actor);
    expect(r.rejected.at(-1)).toEqual({ line: 2001, reason: "TOO_MANY_ROWS" });
  });
});

describe("sendTest", () => {
  it("sem Evolution => 503 WHATSAPP_DISABLED", async () => {
    setWhatsAppTransport(null);
    await expect(svc.sendTest({ telefone: "82999998888" }, actor)).rejects.toMatchObject({ status: 503, code: "WHATSAPP_DISABLED" });
  });
  it("envia o modelo com dados fictícios, marcado [TESTE], com o nome cadastrado do número", async () => {
    m.dest.nomeDe.mockResolvedValue("Ana Souza");
    const send = vi.fn(async () => {});
    setWhatsAppTransport({ send });
    expect(await svc.sendTest({ telefone: "(82) 99999-8888" }, actor)).toEqual({ sent: true });
    expect(m.dest.nomeDe).toHaveBeenCalledWith("5582999998888");
    expect(send).toHaveBeenCalledWith({ to: "5582999998888", text: expect.stringMatching(/^\[TESTE\] Olá, Ana Souza!\n\nAlerta: o estoque do tipo O-/) });
  });
  it("telefone inválido => 400; falha da Evolution => 502 só com código", async () => {
    setWhatsAppTransport({ send: vi.fn(async () => { throw Object.assign(new Error("5582999998888 rejeitado"), { code: "ECONNRESET" }); }) });
    await expect(svc.sendTest({ telefone: "123" }, actor)).rejects.toMatchObject({ status: 400 });
    const err = await svc.sendTest({ telefone: "82999998888" }, actor).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "SEND_FAILED", extra: { details: { reason: "ECONNRESET" } } });
    expect(JSON.stringify(err)).not.toContain("5582999998888");
  });
});

describe("updateRecipient e remoção", () => {
  it("altera nome/opt-out (vazio limpa); inexistente => 404; corpo vazio => 400", async () => {
    m.dest.update.mockResolvedValue({ optOut: true, nome: null });
    expect(await svc.updateRecipient(3, { nome: "   ", optOut: true })).toEqual({ id: 3, optOut: true, nome: null });
    expect(m.dest.update).toHaveBeenLastCalledWith(3, { nome: null, optOut: true });
    m.dest.update.mockResolvedValue(null);
    await expect(svc.updateRecipient(9, { optOut: true })).rejects.toMatchObject({ status: 404 });
    await expect(svc.updateRecipient(3, {})).rejects.toMatchObject({ status: 400 });
  });
  it("remover audita sem dado pessoal; inexistente => 404", async () => {
    m.dest.remove.mockResolvedValueOnce(true);
    await svc.removeRecipient(1, actor);
    expect(m.audit).toHaveBeenCalledWith("REMOVE_WHATSAPP_NOTIFICATION_RECIPIENT", 7, actor.now, [{}]);
    m.dest.remove.mockResolvedValueOnce(false);
    await expect(svc.removeRecipient(2, actor)).rejects.toMatchObject({ status: 404 });
  });
});

describe("history e resend", () => {
  it("histórico devolve só o telefone mascarado", async () => {
    m.outbox.history.mockResolvedValue({ total: 1, items: [{ id: 1, kind: "ESTOQUE_CRITICO", status: "FAILED", toMasked: "5582*****8888", attempts: 5, lastError: "SEND_ERROR", nextAttemptAt: actor.now, sentAt: null, createdAt: actor.now }] });
    const r = await svc.history({ page: "1", pageSize: "10", status: "FAILED" });
    expect(m.outbox.history).toHaveBeenCalledWith(1, 10, "FAILED");
    expect(r).toMatchObject({ page: 1, pageSize: 10, total: 1 });
    expect(r.items[0]).toMatchObject({ to: "5582*****8888", lastError: "SEND_ERROR", attempts: 5 });
    expect(r.items[0]).not.toHaveProperty("toPhone");
  });
  it("reenviar FAILED; não-FAILED => 409 INVALID_TRANSITION; sem conteúdo => 409 CONTENT_EXPIRED; inexistente => 404; sem Evolution => 503", async () => {
    setWhatsAppTransport({ send: vi.fn() });
    m.outbox.requeueFailed.mockResolvedValueOnce(true);
    expect(await svc.resend(1, actor)).toEqual({ id: 1, status: "PENDING" });
    expect(m.audit).toHaveBeenCalledWith("RESEND_WHATSAPP_NOTIFICATION", 7, actor.now, [{}]);
    m.outbox.requeueFailed.mockResolvedValue(false);
    m.outbox.findStatus.mockResolvedValueOnce({ id: 2, status: "SENT" });
    await expect(svc.resend(2, actor)).rejects.toMatchObject({ status: 409, code: "INVALID_TRANSITION" });
    m.outbox.findStatus.mockResolvedValueOnce({ id: 4, status: "FAILED" });
    await expect(svc.resend(4, actor)).rejects.toMatchObject({ status: 409, code: "CONTENT_EXPIRED" });
    m.outbox.findStatus.mockResolvedValueOnce(null);
    await expect(svc.resend(3, actor)).rejects.toMatchObject({ status: 404 });
    setWhatsAppTransport(null);
    await expect(svc.resend(1, actor)).rejects.toMatchObject({ status: 503, code: "WHATSAPP_DISABLED" });
  });
});
