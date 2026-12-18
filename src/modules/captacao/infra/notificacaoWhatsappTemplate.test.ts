import { describe, it, expect } from "vitest";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { WHATSAPP_CONFIG_DEFAULTS } from "../domain/notificacaoWhatsapp.ts";
import { renderWhatsapp } from "./notificacaoWhatsappTemplate.ts";

const ev = (over: Partial<EstoqueCriticoEvent> = {}): EstoqueCriticoEvent => ({
  tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 10, ideal: 30,
  detectadoEm: new Date("2026-12-17T12:00:00Z"), evento: "estoque.critico", ...over,
});
const tpl = { body: WHATSAPP_CONFIG_DEFAULTS.body };

describe("renderWhatsapp", () => {
  it("um tipo: preenche as variáveis (fuso da config), sem saudação sem nome, com rodapé", () => {
    const t = renderWhatsapp(tpl, [ev()], "America/Maceio");
    expect(t).toContain("tipo O-");
    expect(t).toContain("nível Crítico");
    expect(t).toContain("Quantidade atual: 3");
    expect(t).toContain("17/12/2026");
    expect(t.startsWith("Olá")).toBe(false);
    expect(t.endsWith("Aviso interno automático do SGA.")).toBe(true);
  });
  it("com nome abre UMA vez com Olá; vários tipos viram uma mensagem, mais grave primeiro, separada por linha tracejada", () => {
    const t = renderWhatsapp(tpl, [ev({ tipoSanguineo: "A+" }), ev({ tipoSanguineo: "B-", situacao: "EMERGENCIA" })], "America/Maceio", "Ana Souza");
    expect(t.startsWith("Olá, Ana Souza!\n\n")).toBe(true);
    expect(t.match(/Olá, Ana Souza!/g)).toHaveLength(1);
    expect(t.indexOf("tipo B-")).toBeLessThan(t.indexOf("tipo A+"));
    expect(t).toContain("\n----------------------------------------\n");
    expect(t.match(/Aviso interno automático do SGA\./g)).toHaveLength(1);
  });
  it("texto puro: não escapa nem gera HTML", () => {
    const t = renderWhatsapp({ body: "<b>{{tipoSanguineo}}</b> & {{situacao}}" }, [ev()], "America/Maceio");
    expect(t).toContain("<b>O-</b> & Crítico");
  });
  it("respeita o limite do WhatsApp mantendo o rodapé", () => {
    const t = renderWhatsapp({ body: "x".repeat(1000) }, Array.from({ length: 8 }, (_, i) => ev({ tipoSanguineo: `T${i}` })), "America/Maceio");
    expect(t.length).toBeLessThanOrEqual(4000);
    expect(t.endsWith("Aviso interno automático do SGA.")).toBe(true);
  });
  it("sem eventos lança", () => {
    expect(() => renderWhatsapp(tpl, [], "America/Maceio")).toThrow();
  });
  it("{{nome}} no texto posiciona o nome e dispensa a saudação automática; sem nome usa 'equipe'", () => {
    const m = { body: "Oi {{nome}}, estoque {{tipoSanguineo}} em {{situacao}}." };
    const com = renderWhatsapp(m, [ev()], "America/Maceio", "Ana");
    expect(com).toContain("Oi Ana, estoque O- em Crítico.");
    expect(com.startsWith("Olá")).toBe(false);
    expect(renderWhatsapp(m, [ev()], "America/Maceio")).toContain("Oi equipe,");
  });
});

import { doisPrimeirosNomes } from "./notificacaoInternaTemplate.ts";
describe("doisPrimeirosNomes", () => {
  it("mantém só o primeiro e o segundo nome", () => {
    expect(doisPrimeirosNomes("  Maria  Souza Lima Santos ")).toBe("Maria Souza");
    expect(doisPrimeirosNomes("Ana")).toBe("Ana");
  });
});
