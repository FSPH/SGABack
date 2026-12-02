import { describe, it, expect } from "vitest";
import {
  EMAIL_TEMPLATE_VARS,
  HIDDEN_CHARS_GLOBAL_RE,
  HIDDEN_CHARS_RE,
  LITERAL_URL_RE,
  fillTemplate,
  tokenizeTemplate,
  unknownVars,
  usedVars,
} from "./captacaoEmailTemplate.ts";

describe("EMAIL_TEMPLATE_VARS", () => {
  it("pedido não tem {nome}; confirmado não tem {prazo}; {link} só no corpo", () => {
    expect(EMAIL_TEMPLATE_VARS.confirmRequest.subject).toEqual(["agenda", "data_hora", "prazo"]);
    expect(EMAIL_TEMPLATE_VARS.confirmRequest.body).toEqual(["agenda", "data_hora", "prazo", "link"]);
    expect(EMAIL_TEMPLATE_VARS.confirmed.subject).toEqual(["nome", "agenda", "data_hora"]);
    expect(EMAIL_TEMPLATE_VARS.confirmed.body).toEqual(["nome", "agenda", "data_hora", "link"]);
  });
});

describe("unknownVars", () => {
  const allowed = EMAIL_TEMPLATE_VARS.confirmRequest.body;

  it("lista só o que está fora do conjunto, sem repetição", () => {
    expect(unknownVars("{agenda} {nome} {cpf} {nome} {link}", allowed)).toEqual(["nome", "cpf"]);
  });

  it("minúsculas exatas: {Agenda} não é {agenda}", () => {
    expect(unknownVars("{Agenda}", allowed)).toEqual(["Agenda"]);
  });

  it("chaves malformadas e pares duplos são literais (não são variáveis)", () => {
    expect(unknownVars("{ {} {{cpf}} } {a b} {", allowed)).toEqual([]);
  });
});

describe("usedVars / tokenizeTemplate", () => {
  it("usedVars devolve só as permitidas presentes", () => {
    expect(usedVars("{link} {nome} {link}", EMAIL_TEMPLATE_VARS.confirmRequest.body)).toEqual(["link"]);
  });

  it("tokeniza texto e variáveis na ordem", () => {
    expect(tokenizeTemplate("a{x}b")).toEqual([
      { kind: "text", text: "a" },
      { kind: "var", name: "x" },
      { kind: "text", text: "b" },
    ]);
  });
});

describe("fillTemplate", () => {
  it("substitui todas as ocorrências", () => {
    expect(fillTemplate("{agenda} - {agenda}", { agenda: "X" })).toBe("X - X");
  });

  it("uma passada: valor injetado nunca é reinterpretado", () => {
    expect(fillTemplate("{nome} {link}", { nome: "{link}", link: "https://l" })).toBe("{link} https://l");
    expect(fillTemplate("{a}{b}", { a: "{", b: "b}" })).toBe("{b}");
  });

  it("sem valor, malformada ou dupla: permanece literal", () => {
    expect(fillTemplate("{x} {} { {{agenda}} {Agenda}", { agenda: "A" })).toBe("{x} {} { {{agenda}} {Agenda}");
  });

  it("não usa propriedades herdadas do protótipo", () => {
    expect(fillTemplate("{constructor} {toString}", {})).toBe("{constructor} {toString}");
  });
});

describe("unknownVars no assunto: {link} não é permitido", () => {
  it("{link} é desconhecido no assunto e conhecido no corpo", () => {
    expect(unknownVars("{agenda} {link}", EMAIL_TEMPLATE_VARS.confirmRequest.subject)).toEqual(["link"]);
    expect(unknownVars("{agenda} {link}", EMAIL_TEMPLATE_VARS.confirmRequest.body)).toEqual([]);
    expect(unknownVars("{nome} {link}", EMAIL_TEMPLATE_VARS.confirmed.subject)).toEqual(["link"]);
  });
});

describe("LITERAL_URL_RE / HIDDEN_CHARS_RE", () => {
  it.each(["http://x.com", "HTTPS://x", "veja www.x.com", "mailto:a@b", "TEL:123", "a https://b"])("URL literal: %s", (t) => {
    expect(LITERAL_URL_RE.test(t)).toBe(true);
  });

  it.each(["{link}", "sem url", "http sem barras", "tel 123", "awww.x"])("não é URL: %s", (t) => {
    // "awww.x" contém "www." (pega de propósito: bloquear é o lado seguro)
    expect(LITERAL_URL_RE.test(t)).toBe(t === "awww.x");
  });

  it("caracteres invisíveis/bidi são detectados e removidos", () => {
    const hidden = "a\u200bb\u200fc\u202ad\u202ee\u2066f\u2069g\u2060h\ufeffi";
    expect(HIDDEN_CHARS_RE.test(hidden)).toBe(true);
    expect(hidden.replace(HIDDEN_CHARS_GLOBAL_RE, "")).toBe("abcdefghi");
    expect(HIDDEN_CHARS_RE.test("texto normal çãé")).toBe(false);
  });
});
