import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { WHATSAPP_CONFIG_DEFAULTS, type WhatsappConfig } from "../domain/notificacaoWhatsapp.ts";

const models = vi.hoisted(() => ({
  config: { find: vi.fn() },
  dest: { activeRecipients: vi.fn() },
  outbox: { enqueueMany: vi.fn() },
}));
vi.mock("./CaptacaoNotificacaoWhatsapp.ts", () => ({
  CaptacaoNotificacaoWhatsappConfigModel: models.config,
  CaptacaoNotificacaoWhatsappDestinatarioModel: models.dest,
}));
vi.mock("./CaptacaoNotificacaoWhatsappOutbox.ts", () => ({ CaptacaoNotificacaoWhatsappOutboxModel: models.outbox }));

const { WhatsappEstoqueNotifier } = await import("./estoqueAlertaWhatsapp.ts");
const { EnfileirarAvisoError } = await import("./estoqueAlertaEmail.ts");

const cfg = (over: Partial<WhatsappConfig> = {}): WhatsappConfig => ({ ...WHATSAPP_CONFIG_DEFAULTS, enabled: true, updatedAt: null, ...over });
const evento = (over: Partial<EstoqueCriticoEvent> = {}): EstoqueCriticoEvent => ({
  tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 2, minimo: 10, ideal: 30,
  detectadoEm: new Date("2026-12-17T12:00:00Z"), evento: "estoque.critico", ...over,
});
const empresas = (ids: number[]) => async (fn: () => Promise<void>, onError: (id: number, e: unknown) => void) => {
  for (const id of ids) await fn().catch((e) => onError(id, e));
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  models.outbox.enqueueMany.mockImplementation(async (items: unknown[]) => ({ count: items.length }));
});
afterEach(() => vi.restoreAllMocks());

describe("WhatsappEstoqueNotifier", () => {
  it("vários tipos: UMA mensagem por destinatário com todos os tipos; telefone mascarado; saudação só para quem tem nome", async () => {
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([{ telefone: "5582999998888", nome: "Ana Souza" }, { telefone: "5582988887777", nome: null }]);
    await new WhatsappEstoqueNotifier(empresas([1]), () => true).notificar([evento(), evento({ tipoSanguineo: "A+" })]);
    const items = models.outbox.enqueueMany.mock.calls[0][0];
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "ESTOQUE_CRITICO", toPhone: "5582999998888", toMasked: "5582*****8888" });
    expect(items[1]).toMatchObject({ toPhone: "5582988887777", toMasked: "5582*****7777" });
    for (const i of items) {
      expect(i.text).toContain("tipo A+");
      expect(i.text).toContain("tipo O-");
    }
    expect(items[0].text.startsWith("Olá, Ana Souza!\n\n")).toBe(true);
    expect(items[1].text.startsWith("Olá")).toBe(false);
  });

  it("desabilitado, sem configuração ou sem destinatários: não enfileira e não falha", async () => {
    const n = new WhatsappEstoqueNotifier(empresas([1]), () => true);
    models.config.find.mockResolvedValue(cfg({ enabled: false }));
    await expect(n.notificar([evento()])).resolves.toBeUndefined();
    models.config.find.mockResolvedValue(null);
    await expect(n.notificar([evento()])).resolves.toBeUndefined();
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([]);
    await expect(n.notificar([evento()])).resolves.toBeUndefined();
    expect(models.outbox.enqueueMany).not.toHaveBeenCalled();
  });

  it("normalização não gera aviso; sem Evolution configurada nem lê a configuração", async () => {
    await new WhatsappEstoqueNotifier(empresas([1]), () => true).notificar([evento({ evento: "estoque.normalizado" })]);
    await new WhatsappEstoqueNotifier(empresas([1]), () => false).notificar([evento()]);
    expect(models.config.find).not.toHaveBeenCalled();
  });

  it("falha ao enfileirar em alguma empresa lança (o job repete) sem expor o telefone no log", async () => {
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([{ telefone: "5582999998888", nome: null }]);
    models.outbox.enqueueMany.mockRejectedValue(Object.assign(new Error("falha 5582999998888"), { code: "P2002" }));
    await expect(new WhatsappEstoqueNotifier(empresas([1, 2]), () => true).notificar([evento()])).rejects.toBeInstanceOf(EnfileirarAvisoError);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("5582999998888");
  });
});
