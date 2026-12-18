import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { NOTIFICACAO_CONFIG_DEFAULTS, type NotificacaoConfig } from "../domain/notificacaoInterna.ts";

const models = vi.hoisted(() => ({
  config: { find: vi.fn() },
  dest: { activeRecipients: vi.fn() },
  outbox: { enqueueMany: vi.fn() },
}));
vi.mock("./CaptacaoNotificacaoInterna.ts", () => ({
  CaptacaoNotificacaoConfigModel: models.config,
  CaptacaoNotificacaoDestinatarioModel: models.dest,
  CaptacaoNotificacaoOutboxModel: models.outbox,
}));

const { EmailEstoqueNotifier, EnfileirarAvisoError } = await import("./estoqueAlertaEmail.ts");

const cfg = (over: Partial<NotificacaoConfig> = {}): NotificacaoConfig => ({ ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: true, updatedAt: null, ...over });
const evento = (over: Partial<EstoqueCriticoEvent> = {}): EstoqueCriticoEvent => ({
  tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 2, minimo: 10, ideal: 30,
  detectadoEm: new Date("2026-12-17T12:00:00Z"), evento: "estoque.critico", ...over,
});
/** Roda o callback em N "empresas" (ids), como forEachEmpresa: erro de uma não interrompe as outras. */
const empresas = (ids: number[]) => async (fn: () => Promise<void>, onError: (id: number, e: unknown) => void) => {
  for (const id of ids) await fn().catch((e) => onError(id, e));
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  models.outbox.enqueueMany.mockImplementation(async (items: unknown[]) => ({ count: items.length }));
});
afterEach(() => vi.restoreAllMocks());

describe("EmailEstoqueNotifier", () => {
  it("vários tipos no lote: UM e-mail por destinatário com todos os tipos (destinatário mascarado)", async () => {
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([{ email: "ana@fundacao.org", nome: "Ana Souza" }, { email: "bob@fundacao.org", nome: null }]);
    await new EmailEstoqueNotifier(empresas([1]), () => true).notificar([evento(), evento({ tipoSanguineo: "A+" })]);
    const items = models.outbox.enqueueMany.mock.calls[0][0];
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "ESTOQUE_CRITICO", toEmail: "ana@fundacao.org", toMasked: "a***@fundacao.org" });
    expect(items[1]).toMatchObject({ toEmail: "bob@fundacao.org", toMasked: "b***@fundacao.org" });
    for (const i of items) {
      expect(i.subject).toContain("A+, O-");
      expect(i.text).toContain("tipo A+");
      expect(i.text).toContain("tipo O-");
    }
    expect(items[0].subject).toBe(items[1].subject);
    // Saudação só para quem tem nome, uma vez no começo; o texto dos tipos é o mesmo.
    expect(items[0].text.startsWith("Olá, Ana Souza!\n\n")).toBe(true);
    expect(items[1].text.startsWith("Olá")).toBe(false);
    expect(items[0].html).toContain("Olá, Ana Souza!");
    expect(items[0].text.match(/Olá, Ana Souza!/g)).toHaveLength(1);
  });

  it("desabilitado, sem configuração ou sem destinatários: não enfileira e não falha", async () => {
    const n = new EmailEstoqueNotifier(empresas([1]), () => true);
    models.config.find.mockResolvedValue(cfg({ enabled: false }));
    await expect(n.notificar([evento()])).resolves.toBeUndefined();
    models.config.find.mockResolvedValue(null);
    await expect(n.notificar([evento()])).resolves.toBeUndefined();
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([]);
    await expect(n.notificar([evento()])).resolves.toBeUndefined();
    expect(models.outbox.enqueueMany).not.toHaveBeenCalled();
  });

  it("só consulta quem não está em optOut (a lista vem de activeRecipients) e ignora estoque.normalizado", async () => {
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([{ email: "ativo@x.com", nome: null }]);
    const n = new EmailEstoqueNotifier(empresas([1]), () => true);
    await n.notificar([evento({ evento: "estoque.normalizado", situacao: "IDEAL" })]);
    expect(models.dest.activeRecipients).not.toHaveBeenCalled();
    await n.notificar([evento()]);
    expect(models.outbox.enqueueMany.mock.calls[0][0].map((i: { toEmail: string }) => i.toEmail)).toEqual(["ativo@x.com"]);
  });

  it("sem SMTP no sistema: não enfileira e não falha", async () => {
    await new EmailEstoqueNotifier(empresas([1]), () => false).notificar([evento()]);
    expect(models.config.find).not.toHaveBeenCalled();
  });

  it("falha de enfileirar em alguma empresa: lança (estado não muda), sem vazar e-mail; as demais seguem", async () => {
    models.config.find.mockResolvedValue(cfg());
    models.dest.activeRecipients.mockResolvedValue([{ email: "segredo@x.com", nome: null }]);
    models.outbox.enqueueMany.mockRejectedValueOnce(Object.assign(new Error("boom segredo@x.com"), { code: "P1001" })).mockImplementation(async (i: unknown[]) => ({ count: i.length }));
    await expect(new EmailEstoqueNotifier(empresas([1, 2]), () => true).notificar([evento()])).rejects.toBeInstanceOf(EnfileirarAvisoError);
    expect(models.outbox.enqueueMany).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("segredo@x.com");
  });
});
