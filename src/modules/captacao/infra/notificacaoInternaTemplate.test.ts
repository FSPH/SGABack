import { describe, it, expect } from "vitest";
import { renderNotificacao, sampleEvent, valuesOf } from "./notificacaoInternaTemplate.ts";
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
