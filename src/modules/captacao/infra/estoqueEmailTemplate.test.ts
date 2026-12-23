import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TIPOS_PAINEL, type NivelPainel, type PainelEstoque } from "../domain/estoquePainel.ts";
import { anexosDoHtml } from "./estoqueEmailImagens.ts";
import { renderEstoqueEmail, type EstoqueEmailData } from "./estoqueEmailTemplate.ts";

const painel = (niveis: Partial<Record<string, NivelPainel>> = {}): PainelEstoque => ({
  itens: TIPOS_PAINEL.map((tipo) => ({ tipo, nivel: niveis[tipo] ?? "ADEQUADO" })),
  lidoEm: new Date("2026-12-24T01:30:00Z"), // 23/12 às 22:30 em Maceió
});
const LINK = "https://sga.example/#/agendar?empresa=padrao";
const render = (over: Partial<EstoqueEmailData> = {}) =>
  renderEstoqueEmail({ subject: "s", nome: "Pedro Elias Chagas", painel: painel(), timeZone: "America/Maceio", linkAgendamento: LINK, ...over });

describe("renderEstoqueEmail", () => {
  it("saúda com os dois primeiros nomes; sem nome cadastrado usa 'colega'", () => {
    expect(render().html).toContain("<strong>Olá, Pedro Elias!</strong>");
    expect(render().text).toContain("Olá, Pedro Elias!");
    for (const nome of [null, undefined, ""]) expect(render({ nome }).html).toContain("Olá, colega!");
  });

  it("mostra os 8 tipos com a situação do painel e a data da leitura no fuso da empresa", () => {
    const { html, text } = render({ painel: painel({ "O-": "CRITICO", "A+": "ALERTA", "AB-": "SEM_DADOS", "O+": "EMERGENCIA" }) });
    for (const tipo of ["A+", "B+", "AB+", "O+", "A−", "B−", "AB−", "O−"]) expect(html).toContain(`>${tipo}</td>`);
    expect(html).toContain("Atualizado em: 23/12/2026");
    expect(html.match(/Adequado/g)).toHaveLength(4);
    for (const linha of ["O+: Emergência", "O-: Crítico", "A+: Alerta", "AB-: Sem dados", "B+: Adequado"]) expect(text).toContain(linha);
    expect(html).not.toMatch(/fict[ií]cio/i);
  });

  it("o botão leva ao agendamento; sem link configurado não há botão morto", () => {
    expect(render().html).toContain(`href="${LINK}"`);
    const sem = render({ linkAgendamento: null });
    expect(sem.html).not.toContain("Quero doar sangue");
    expect(sem.html).not.toContain("<a ");
    expect(sem.text).not.toContain("Quero doar sangue");
  });

  it("escapa o nome e o link", () => {
    const { html } = render({ nome: "<img/src=x> \"Zé", linkAgendamento: 'https://x/"><script>' });
    expect(html).not.toContain("<img/src");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;img/src=x&gt;");
  });
});

describe("anexosDoHtml", () => {
  it("anexa cada imagem usada uma vez, e o arquivo existe", () => {
    const { html } = render({ painel: painel({ "O-": "CRITICO", "A+": "ALERTA", "AB-": "SEM_DADOS", "O+": "EMERGENCIA" }) });
    const anexos = anexosDoHtml(html);
    const usados = new Set([...html.matchAll(/src="cid:([^"]+)"/g)].map((m) => m[1]));
    expect(new Set(anexos.map((a) => a.cid))).toEqual(usados);
    for (const a of anexos) expect(existsSync(a.path), a.path).toBe(true);
  });
  it("não anexa ícone de situação que não aparece, nem nada em HTML sem cid (avisos antigos da fila)", () => {
    expect(anexosDoHtml(render().html).map((a) => a.filename)).not.toContain("ponto-critico.png");
    expect(anexosDoHtml("<p>antigo</p>")).toEqual([]);
  });
});
