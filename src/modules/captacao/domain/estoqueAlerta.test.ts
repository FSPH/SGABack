import { describe, it, expect } from "vitest";
import { decidirNotificacao, detectarCriticos, eventoDe } from "./estoqueAlerta.ts";
import type { EstoqueSanguineoDto, SituacaoEstoque } from "./estoque.ts";

const H = 3_600_000;
const agora = new Date("2026-12-17T12:00:00Z");
const ha = (ms: number) => new Date(agora.getTime() - ms);
const estado = (situacao: SituacaoEstoque, desdeMs: number) => ({ situacao, notificadoEm: ha(desdeMs) });

describe("decidirNotificacao (tabela de transições)", () => {
  type Caso = [string, SituacaoEstoque, ReturnType<typeof estado> | undefined, number, SituacaoEstoque, string];
  const casos: Caso[] = [
    ["ideal sem estado", "IDEAL", undefined, 6 * H, "CRITICO", "IGNORAR"],
    ["alerta (abaixo do nível) sem estado", "ALERTA", undefined, 6 * H, "CRITICO", "IGNORAR"],
    ["desconhecida sem estado", "DESCONHECIDA", undefined, 6 * H, "CRITICO", "IGNORAR"],
    ["entrou em crítico", "CRITICO", undefined, 6 * H, "CRITICO", "NOTIFICAR"],
    ["entrou em emergência", "EMERGENCIA", undefined, 6 * H, "CRITICO", "NOTIFICAR"],
    ["piorou crítico -> emergência", "EMERGENCIA", estado("CRITICO", 1000), 6 * H, "CRITICO", "NOTIFICAR"],
    ["continua crítico antes do lembrete", "CRITICO", estado("CRITICO", 6 * H - 1), 6 * H, "CRITICO", "IGNORAR"],
    ["continua crítico no lembrete", "CRITICO", estado("CRITICO", 6 * H), 6 * H, "CRITICO", "NOTIFICAR"],
    ["melhorou emergência -> crítico (ainda crítico) antes do lembrete", "CRITICO", estado("EMERGENCIA", H), 6 * H, "CRITICO", "IGNORAR"],
    ["lembrete desligado (0) nunca repete", "CRITICO", estado("CRITICO", 1000 * H), 0, "CRITICO", "IGNORAR"],
    ["normalizou (ideal com estado)", "IDEAL", estado("CRITICO", H), 6 * H, "CRITICO", "RESOLVIDO"],
    ["caiu para alerta com estado", "ALERTA", estado("EMERGENCIA", H), 6 * H, "CRITICO", "RESOLVIDO"],
    ["desconhecida com estado: não prova normalização, mantém", "DESCONHECIDA", estado("CRITICO", H), 6 * H, "CRITICO", "IGNORAR"],
    ["nível EMERGENCIA: crítico não dispara", "CRITICO", undefined, 6 * H, "EMERGENCIA", "IGNORAR"],
    ["nível EMERGENCIA: emergência dispara", "EMERGENCIA", undefined, 6 * H, "EMERGENCIA", "NOTIFICAR"],
    ["nível EMERGENCIA: emergência -> crítico resolve", "CRITICO", estado("EMERGENCIA", H), 6 * H, "EMERGENCIA", "RESOLVIDO"],
  ];
  it.each(casos)("%s", (_nome, atual, anterior, repetirMs, nivel, esperado) => {
    expect(decidirNotificacao(atual, anterior, agora, repetirMs, nivel)).toBe(esperado);
  });
});

describe("detectarCriticos", () => {
  const item = (tipo: string, situacao: string | null): EstoqueSanguineoDto =>
    ({ tipoSanguineo: tipo, grupoabo: tipo, fatorrh: "+", quantidade: 0, minimo: null, ideal: null, situacao, hemocomponentes: [], cobertura: null, alertaMax: null, alertaMin: null, criticoMax: null, criticoMin: null, limiarEmergencia: null, updatedAt: null });
  const itens = [item("A", "Emergência"), item("B", "Crítico"), item("C", "Alerta"), item("D", "Ideal"), item("E", null)];

  it("nível CRITICO pega CRITICO e EMERGENCIA (texto da view, com acento)", () => {
    expect(detectarCriticos(itens, "CRITICO").map((i) => i.tipoSanguineo)).toEqual(["A", "B"]);
  });

  it("nível EMERGENCIA pega só EMERGENCIA", () => {
    expect(detectarCriticos(itens, "EMERGENCIA").map((i) => i.tipoSanguineo)).toEqual(["A"]);
  });
});

describe("eventoDe", () => {
  it("EMERGENCIA => estoque.emergencia; demais => estoque.critico", () => {
    expect(eventoDe("EMERGENCIA")).toBe("estoque.emergencia");
    expect(eventoDe("CRITICO")).toBe("estoque.critico");
  });
});
