import { describe, it, expect, vi, beforeEach } from "vitest";
import { avisarCriticosAoLigar, type AoLigarDeps } from "./notificacaoAoLigar.ts";

const row = (grupoabo: string, fatorrh: string, estoque: number, situacao: string) =>
  ({ grupoabo, fatorrh, estoque, minimo: 30, ideal: 60, situacao, updated: null, alerta_max: null, alerta_min: null, critico_max: null, critoco_min: null, emergencia: null, cobertura: null }) as never;

const now = new Date("2026-12-18T12:00:00Z");
let deps: AoLigarDeps & { enfileirar: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  deps = {
    canalAtivo: () => true,
    ler: async () => [row("O", "n", 8, "CRITICO"), row("A", "p", 70, "IDEAL"), row("B", "n", 4, "EMERGENCIA"), row("AB", "p", 20, "ALERTA")],
    nivel: () => "CRITICO",
    enfileirar: vi.fn(async (e: unknown[]) => e.length * 3),
    jaAvisadoDesde: vi.fn(async () => false),
    janelaMs: () => 6 * 3_600_000,
  };
});

describe("avisarCriticosAoLigar", () => {
  it("enfileira só os tipos no nível de alerta (Crítico e Emergência), com os valores atuais", async () => {
    expect(await avisarCriticosAoLigar(now, deps)).toBe(6);
    const eventos = deps.enfileirar.mock.calls[0]![0] as Array<Record<string, unknown>>;
    expect(eventos.map((e) => [e.tipoSanguineo, e.evento, e.quantidade])).toEqual([["O-", "estoque.critico", 8], ["B-", "estoque.emergencia", 4]]);
    expect(eventos[0]).toMatchObject({ minimo: 30, ideal: 60, detectadoEm: now, situacaoAnterior: null });
    expect(deps.enfileirar.mock.calls[0]![1]).toMatchObject({ lidoEm: now, itens: expect.arrayContaining([{ tipo: "A+", nivel: "ADEQUADO" }, { tipo: "AB+", nivel: "ALERTA" }]) });
  });
  it("nível EMERGENCIA: só os de emergência", async () => {
    await avisarCriticosAoLigar(now, { ...deps, nivel: () => "EMERGENCIA" });
    expect((deps.enfileirar.mock.calls[0]![0] as unknown[]).length).toBe(1);
  });
  it("já há aviso de estoque recente (fila/enviado) => não duplica; consulta a janela de 6 h", async () => {
    const jaAvisadoDesde = vi.fn(async () => true);
    expect(await avisarCriticosAoLigar(now, { ...deps, jaAvisadoDesde })).toBe(0);
    expect(deps.enfileirar).not.toHaveBeenCalled();
    expect(jaAvisadoDesde).toHaveBeenCalledWith(new Date(now.getTime() - 6 * 3_600_000));
  });
  it("nada crítico, sem SMTP ou estoque vazio => não enfileira", async () => {
    expect(await avisarCriticosAoLigar(now, { ...deps, ler: async () => [row("A", "p", 70, "IDEAL")] })).toBe(0);
    expect(await avisarCriticosAoLigar(now, { ...deps, canalAtivo: () => false })).toBe(0);
    expect(await avisarCriticosAoLigar(now, { ...deps, ler: async () => [] })).toBe(0);
    expect(deps.enfileirar).not.toHaveBeenCalled();
  });
  it("erro de leitura ou da fila nunca lança (não pode impedir salvar a configuração)", async () => {
    expect(await avisarCriticosAoLigar(now, { ...deps, ler: async () => { throw new Error("mysql fora"); } })).toBe(0);
    expect(await avisarCriticosAoLigar(now, { ...deps, enfileirar: async () => { throw new Error("db"); } })).toBe(0);
  });
});

describe("avisarCriticosWhatsappAoLigar", () => {
  it("mesma trava e mesmo filtro, com o canal WhatsApp (sem Evolution não enfileira)", async () => {
    const { avisarCriticosWhatsappAoLigar } = await import("./notificacaoAoLigar.ts");
    expect(await avisarCriticosWhatsappAoLigar(now, deps)).toBe(6);
    expect(await avisarCriticosWhatsappAoLigar(now, { ...deps, jaAvisadoDesde: async () => true })).toBe(0);
    expect(await avisarCriticosWhatsappAoLigar(now, { ...deps, canalAtivo: () => false })).toBe(0);
    expect(deps.enfileirar).toHaveBeenCalledTimes(1);
  });
});
