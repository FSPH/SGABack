import { describe, it, expect } from "vitest";
import { markdownToHtml, markdownToText, stripPrivateMarkers, VAR_CLOSE, VAR_OPEN } from "./captacaoEmailMarkdown.ts";

describe("markdownToHtml", () => {
  it("negrito, itálico e aninhamento", () => {
    expect(markdownToHtml("a **forte** e *leve*")).toBe("<div><p>a <strong>forte</strong> e <em>leve</em></p></div>");
    expect(markdownToHtml("**x *y* z**")).toBe("<div><p><strong>x <em>y</em> z</strong></p></div>");
  });

  it("parágrafos (linha em branco), quebra simples e lista", () => {
    expect(markdownToHtml("um\ndois\n\ntres")).toBe("<div><p>um<br>dois</p><p>tres</p></div>");
    expect(markdownToHtml("Itens:\n- a\n- **b**\nfim")).toBe("<div><p>Itens:</p><ul><li>a</li><li><strong>b</strong></li></ul><p>fim</p></div>");
  });

  it("nunca aceita HTML do admin: tudo é escapado antes das tags", () => {
    const html = markdownToHtml('<script>alert(1)</script> <img src=x onerror="a()"> **<b>x</b>**');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>&lt;b&gt;x&lt;/b&gt;</strong>");
  });

  it("não há link: [x](https://...) fica como texto", () => {
    expect(markdownToHtml("[x](https://a.com)")).not.toContain("<a");
  });

  it("asterisco solto e marcador sem fechamento não formatam", () => {
    expect(markdownToHtml("2 * 3 * 4")).not.toContain("<em>");
    expect(markdownToHtml("**aberto")).not.toContain("<strong>");
  });
});

describe("markdownToText / stripPrivateMarkers", () => {
  it("texto puro sem os marcadores, lista mantida", () => {
    expect(markdownToText("a **b** *c*\n- item")).toBe("a b c\n- item");
  });

  it("remove os marcadores privados (o admin não forja espaço de variável)", () => {
    expect(stripPrivateMarkers(`a${VAR_OPEN}0${VAR_CLOSE}b`)).toBe("a0b");
  });
});
