import { describe, expect, it } from "vitest";
import { TIPOS_PAINEL, type NivelPainel, type PainelEstoque } from "../domain/estoquePainel.ts";
import { renderEstoqueEmail, type EstoqueEmailData } from "./estoqueEmailTemplate.ts";

const painel = (niveis: Partial<Record<string, NivelPainel>> = {}): PainelEstoque => ({
  itens: TIPOS_PAINEL.map((tipo) => ({ tipo, nivel: niveis[tipo] ?? "ADEQUADO" })),
  lidoEm: new Date("2026-12-24T01:30:00Z"), // 23/12 às 22:30 em Maceió
});
const LINK = "https://sga.example/#/agendar?empresa=padrao";
const render = (over: Partial<EstoqueEmailData> = {}) =>
  renderEstoqueEmail({ subject: "s", nome: "Pedro Elias Chagas", painel: painel(), timeZone: "America/Maceio", linkAgendamento: LINK, origemPublica: "https://sga.example", ...over });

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

describe("imagens do e-mail", () => {
  const TODOS = painel({ "O-": "CRITICO", "A+": "ALERTA", "AB-": "SEM_DADOS", "O+": "EMERGENCIA" });
  const srcs = (html: string) => [...html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1]);

  it("vêm do site por URL absoluta (nada embutido por cid)", () => {
    const { html } = render({ painel: TODOS });
    const arquivos = ["arte-topo.jpg", "astec.png", "coracao.png", "governo.jpg", "ponto-emergencia.png", "ponto-critico.png", "ponto-alerta.png", "ponto-adequado.png", "ponto-sem-dados.png"];
    expect(new Set(srcs(html))).toEqual(new Set(arquivos.map((a) => `https://sga.example/assets/email-hemose/${a}`)));
    expect(html).not.toContain("cid:");
  });

  it("sem origem pública: nenhuma imagem quebrada, e as situações continuam escritas", () => {
    const { html } = render({ painel: TODOS, origemPublica: null });
    expect(srcs(html)).toEqual([]);
    for (const nivel of ["Emergência", "Crítico", "Alerta", "Adequado", "Sem dados"]) expect(html).toContain(nivel);
  });
});
