import { describe, it, expect } from "vitest";
import { renderEventos, renderNotificacao, sampleEvent, valuesOf } from "./notificacaoInternaTemplate.ts";
import { NOTIFICACAO_CONFIG_DEFAULTS } from "../domain/notificacaoInterna.ts";

const NOW = new Date("2026-12-17T15:30:00Z");
const values = valuesOf(sampleEvent(NOW), "America/Maceio");

describe("renderNotificacao", () => {
  it("preenche as variáveis no assunto, no texto e no html", () => {
    const c = renderNotificacao(NOTIFICACAO_CONFIG_DEFAULTS, values);
    expect(c.subject).toBe("Alerta: estoque de sangue O- em nível Crítico");
    expect(c.text).toContain("Quantidade atual: 3");
    expect(c.text).toContain("Mínimo: 10");
    expect(c.html).toContain("Quantidade atual: 3<br>Mínimo: 10");
    expect(values.detectadoEm).toMatch(/17\/12\/2026|17\/12\/26/);
  });
  it("escapa HTML do template e dos valores (corpo é texto puro)", () => {
    const c = renderNotificacao({ subject: "x", body: "<script>alert(1)</script> {{tipoSanguineo}}" }, { ...values, tipoSanguineo: '"><img src=x onerror=1>' });
    expect(c.html).not.toContain("<script>");
    expect(c.html).not.toContain("<img");
    expect(c.html).toContain("&lt;script&gt;");
    expect(c.html).toContain("&quot;&gt;&lt;img");
    expect(c.text).toContain("<script>"); // text/plain não precisa de escape
  });
  it("assunto sem CR/LF mesmo que o valor tenha", () => {
    const c = renderNotificacao({ subject: "Tipo {{tipoSanguineo}}", body: "corpo" }, { ...values, tipoSanguineo: "A+\r\nBcc: x@y.z" });
    expect(c.subject).not.toMatch(/[\r\n]/);
  });
  it("minimo/ideal nulos viram '-'", () => {
    const v = valuesOf({ ...sampleEvent(NOW), minimo: null, ideal: null }, "America/Maceio");
    expect([v.minimo, v.ideal]).toEqual(["-", "-"]);
  });
});

describe("renderEventos (vários tipos em um só e-mail)", () => {
  const ev = (tipoSanguineo: string, situacao: "CRITICO" | "EMERGENCIA", quantidade: number) => ({ ...sampleEvent(NOW), tipoSanguineo, situacao, quantidade });
  it("com um evento é igual a renderNotificacao", () => {
    expect(renderEventos(NOTIFICACAO_CONFIG_DEFAULTS, [sampleEvent(NOW)], "America/Maceio")).toEqual(renderNotificacao(NOTIFICACAO_CONFIG_DEFAULTS, values));
  });
  it("repete o corpo por tipo (pior primeiro) e lista tipos e situações no assunto", () => {
    const c = renderEventos(NOTIFICACAO_CONFIG_DEFAULTS, [ev("O-", "CRITICO", 8), ev("B-", "EMERGENCIA", 4), ev("A-", "CRITICO", 9)], "America/Maceio");
    expect(c.subject).toBe("Alerta: estoque de sangue B-, A-, O- em nível Emergência / Crítico");
    const ordem = ["tipo B-", "tipo A-", "tipo O-"].map((t) => c.text.indexOf(t));
    expect(ordem.every((i) => i >= 0)).toBe(true);
    expect([...ordem].sort((a, b) => a - b)).toEqual(ordem);
    expect(c.text).toContain("Quantidade atual: 4");
    expect(c.text.match(/-{10,}/g)).toHaveLength(2);
    expect(c.html).toContain("tipo O-");
  });
  it("mesma situação nos vários tipos => uma só no assunto; sem eventos => erro", () => {
    expect(renderEventos(NOTIFICACAO_CONFIG_DEFAULTS, [ev("O-", "CRITICO", 8), ev("B-", "CRITICO", 4)], "America/Maceio").subject).toBe("Alerta: estoque de sangue B-, O- em nível Crítico");
    expect(() => renderEventos(NOTIFICACAO_CONFIG_DEFAULTS, [], "America/Maceio")).toThrow();
  });
});
