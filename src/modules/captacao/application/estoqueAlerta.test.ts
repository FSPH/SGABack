import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createVerificarEstoque } from "./estoqueAlerta.ts";
import type { VerificarEstoqueDeps } from "./estoqueAlerta.ts";
import type { EstoqueAlertaNotifier } from "./estoqueAlertaPorts.ts";
import { createAlertaEstadoMemoria } from "../infra/alertaEstadoMemoria.ts";
import type { EstoqueSanguineoRow } from "../domain/estoque.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";

const H = 3_600_000;
const row = (grupoabo: string, fatorrh: string, situacao: string | null, estoque = 1): EstoqueSanguineoRow =>
  ({ grupoabo, fatorrh, estoque, minimo: 5, ideal: 10, situacao }) as EstoqueSanguineoRow;

function setup(over: Partial<VerificarEstoqueDeps> = {}) {
  let rows: EstoqueSanguineoRow[] = [];
  let now = new Date("2026-12-17T12:00:00Z");
  const enviados: EstoqueCriticoEvent[][] = [];
  const notifier: EstoqueAlertaNotifier = { notificar: vi.fn(async (e: EstoqueCriticoEvent[]) => void enviados.push(e)) };
  const store = createAlertaEstadoMemoria();
  const deps: VerificarEstoqueDeps = {
    reader: { ler: async () => rows },
    store,
    notifiers: [notifier],
    clock: { now: () => now },
    nivelMinimo: "CRITICO",
    repetirMs: 6 * H,
    ...over,
  };
  return {
    verificar: createVerificarEstoque(deps),
    store,
    notifier,
    enviados,
    setRows: (r: EstoqueSanguineoRow[]) => void (rows = r),
    avancar: (ms: number) => void (now = new Date(now.getTime() + ms)),
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("createVerificarEstoque", () => {
  it("notifica tipos críticos (agregados) e guarda o estado; não repete antes do lembrete", async () => {
    const t = setup();
    t.setRows([row("O", "N", "Crítico", 2), row("O", "neg", "Emergência", 1), row("A", "P", "Ideal")]);

    expect(await t.verificar()).toEqual({ notificados: 1, resolvidos: 0, erros: 0 });
    expect(t.enviados[0]).toEqual([
      expect.objectContaining({ tipoSanguineo: "O-", situacao: "EMERGENCIA", situacaoAnterior: null, quantidade: 3, minimo: 5, ideal: 10, evento: "estoque.emergencia" }),
    ]);
    expect(t.store.get("O-")?.situacao).toBe("EMERGENCIA");
    // O painel vai junto, da mesma leitura: inclui os tipos que não dispararam alerta.
    const painel = vi.mocked(t.notifier.notificar).mock.calls[0]![1];
    expect(painel.lidoEm).toEqual(new Date("2026-12-17T12:00:00Z"));
    expect(painel.itens).toHaveLength(8);
    expect(painel.itens).toEqual(expect.arrayContaining([{ tipo: "O-", nivel: "EMERGENCIA" }, { tipo: "A+", nivel: "ADEQUADO" }, { tipo: "B+", nivel: "SEM_DADOS" }]));

    t.avancar(H);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 0 });
    expect(t.notifier.notificar).toHaveBeenCalledTimes(1);
  });

  it("lembrete após repetirMs e normalização (estoque.normalizado limpa o estado)", async () => {
    const t = setup();
    t.setRows([row("B", "P", "Crítico")]);
    await t.verificar();
    t.avancar(6 * H);
    expect(await t.verificar()).toEqual({ notificados: 1, resolvidos: 0, erros: 0 });
    expect(t.enviados[1][0]).toMatchObject({ evento: "estoque.critico", situacaoAnterior: "CRITICO" });

    t.setRows([row("B", "P", "Ideal")]);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 1, erros: 0 });
    expect(t.enviados[2][0]).toMatchObject({ tipoSanguineo: "B+", situacao: "IDEAL", situacaoAnterior: "CRITICO", evento: "estoque.normalizado" });
    expect(t.store.get("B+")).toBeUndefined();
  });

  it("leitura vazia aborta sem mudar estado nem notificar", async () => {
    const t = setup();
    t.setRows([row("B", "P", "Crítico")]);
    await t.verificar();
    t.setRows([]);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 0 });
    expect(t.store.get("B+")).toBeDefined();
    expect(t.notifier.notificar).toHaveBeenCalledTimes(1);
  });

  it("falha na leitura aborta (loga só o código) sem mudar estado", async () => {
    const t = setup({ reader: { ler: async () => { throw Object.assign(new Error("host=segredo"), { code: "ECONNREFUSED" }); } } });
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 1 });
    expect(String((console.error as any).mock.calls[0][0])).toContain("ECONNREFUSED");
    expect(String((console.error as any).mock.calls[0][0])).not.toContain("segredo");
  });

  it("falha em um destino: nenhum estado muda (tenta de novo na próxima rodada)", async () => {
    const ok: EstoqueAlertaNotifier = { notificar: vi.fn(async () => {}) };
    const ruim: EstoqueAlertaNotifier = { notificar: vi.fn(async () => { throw Object.assign(new Error("x"), { code: "ESTOQUE_WEBHOOK_HTTP", responseCode: 500 }); }) };
    const t = setup({ notifiers: [ok, ruim] });
    t.setRows([row("B", "P", "Crítico")]);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 1 });
    expect(t.store.get("B+")).toBeUndefined();
    expect(String((console.error as any).mock.calls[0][0])).toContain("ESTOQUE_WEBHOOK_HTTP 500");

    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 1 });
    expect(ruim.notificar).toHaveBeenCalledTimes(2);
  });

  it("falha em um destino: quem já aceitou não recebe o mesmo evento de novo", async () => {
    const ok: EstoqueAlertaNotifier = { notificar: vi.fn(async () => {}) };
    let cai = true;
    const instavel: EstoqueAlertaNotifier = { notificar: vi.fn(async () => { if (cai) throw new Error("x"); }) };
    const t = setup({ notifiers: [ok, instavel] });
    t.setRows([row("B", "P", "Crítico")]);
    await t.verificar();
    await t.verificar();
    expect(ok.notificar).toHaveBeenCalledTimes(1);
    cai = false;
    expect(await t.verificar()).toEqual({ notificados: 1, resolvidos: 0, erros: 0 });
    expect(ok.notificar).toHaveBeenCalledTimes(1);
    expect(instavel.notificar).toHaveBeenCalledTimes(3);
    expect(t.store.get("B+")).toBeDefined();
  });

  it("emergência -> crítico -> emergência: a segunda piora notifica de novo", async () => {
    const t = setup();
    t.setRows([row("B", "P", "Emergência")]);
    await t.verificar();
    t.avancar(H);
    t.setRows([row("B", "P", "Crítico")]);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 0 });
    expect(t.store.get("B+")?.situacao).toBe("CRITICO");
    t.avancar(H);
    t.setRows([row("B", "P", "Emergência")]);
    expect(await t.verificar()).toEqual({ notificados: 1, resolvidos: 0, erros: 0 });
  });

  it("situação desconhecida não normaliza nem apaga o estado", async () => {
    const t = setup();
    t.setRows([row("B", "P", "Crítico")]);
    await t.verificar();
    t.avancar(H);
    t.setRows([row("B", "P", null)]);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 0 });
    expect(t.store.get("B+")).toBeDefined();
  });

  it("nada crítico => não chama os destinos", async () => {
    const t = setup();
    t.setRows([row("A", "P", "Ideal"), row("B", "P", "Alerta")]);
    expect(await t.verificar()).toEqual({ notificados: 0, resolvidos: 0, erros: 0 });
    expect(t.notifier.notificar).not.toHaveBeenCalled();
  });
});
