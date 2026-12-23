import { describe, it, expect } from "vitest";
import { renderAssunto, sampleEvent, valuesOf } from "./notificacaoInternaTemplate.ts";
import { NOTIFICACAO_CONFIG_DEFAULTS } from "../domain/notificacaoInterna.ts";

const NOW = new Date("2026-12-17T15:30:00Z");
const TZ = "America/Maceio";
const ASSUNTO = NOTIFICACAO_CONFIG_DEFAULTS.subject;
const ev = (tipoSanguineo: string, situacao: "CRITICO" | "EMERGENCIA" = "CRITICO") => ({ ...sampleEvent(NOW), tipoSanguineo, situacao });

describe("valuesOf", () => {
  it("formata a data no fuso e usa '-' para mínimo/ideal nulos", () => {
    const v = valuesOf({ ...sampleEvent(NOW), minimo: null, ideal: null }, TZ);
    expect([v.minimo, v.ideal]).toEqual(["-", "-"]);
    expect(v.detectadoEm).toMatch(/17\/12\/(20)?26,? 12:30/);
  });
});

describe("renderAssunto", () => {
  it("um tipo", () => {
    expect(renderAssunto(ASSUNTO, [ev("O-")], TZ)).toBe("Alerta: estoque de sangue O- em nível Crítico");
  });
  it("vários tipos: do mais grave ao menos grave, situações sem repetir", () => {
    expect(renderAssunto(ASSUNTO, [ev("O-"), ev("B-", "EMERGENCIA"), ev("A-")], TZ)).toBe("Alerta: estoque de sangue B-, A-, O- em nível Emergência / Crítico");
    expect(renderAssunto(ASSUNTO, [ev("O-"), ev("B-")], TZ)).toBe("Alerta: estoque de sangue B-, O- em nível Crítico");
  });
  it("sem CR/LF mesmo que o valor tenha", () => {
    expect(renderAssunto("Tipo {{tipoSanguineo}}", [ev("A+\r\nBcc: x@y.z")], TZ)).not.toMatch(/[\r\n]/);
  });
  it("{{nome}} usa os dois primeiros nomes", () => {
    expect(renderAssunto("{{nome}}, doe {{tipoSanguineo}}", [ev("O-")], TZ, "Ana Souza Lima")).toBe("Ana Souza, doe O-");
  });
  it("nenhum tipo crítico (e-mail de teste): assunto neutro, sem afirmar alerta", () => {
    expect(renderAssunto(ASSUNTO, [], TZ)).toBe("Estoque de sangue do HEMOSE");
  });
});
