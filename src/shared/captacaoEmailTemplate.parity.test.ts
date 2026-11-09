import { describe, it, expect, beforeAll } from "vitest";
import { existsSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { EMAIL_BODY_MAX, EMAIL_REQUEST_BODY_MAX, EMAIL_SUBJECT_MAX } from "./captacao.ts";
import { EMAIL_TEMPLATE_VARS, HIDDEN_CHARS_RE, LITERAL_URL_RE, unknownVars } from "./captacaoEmailTemplate.ts";

/**
 * Paridade back/front dos textos de e-mail. O front espelha à mão EMAIL_TEMPLATE_VARS, os limites, o `unknownVars` e as
 * regexes de URL literal / caracteres invisíveis (SGAFront/src/shared/captacao.ts). Com os repositórios lado a lado,
 * importamos o espelho real e comparamos COMPORTAMENTO; divergir faz o front bloquear (ou deixar passar) o que o back
 * decide diferente. Sem o SGAFront ao lado (repos separados no CI) a suíte é pulada.
 */
const FRONT_FILE = join(process.cwd(), "..", "SGAFront", "src", "shared", "captacao.ts");
const hasFront = existsSync(FRONT_FILE);

// O front devolve "{nome}"; o back, "nome".
const bare = (list: string[]) => list.map((v) => v.replace(/^\{(.*)\}$/s, "$1"));

const CORPUS = [
  "",
  "sem variáveis",
  "{agenda} {data_hora} {prazo} {link} {nome}",
  "{nome} {nome} {cpf} {cpf}",
  "{Agenda} {AGENDA} {Nome}",
  "{} { } {  }",
  "{{nome}} {{ nome }} {{}}",
  "{{{nome}}}",
  "{ {nome} }",
  "{nome",
  "nome}",
  "{a b} {a-b} {a.b} {1abc} {_x} {x1} {açaí} {nome }  { nome}",
  "{agenda}{link}{prazo}",
  "linha 1\n{nome}\r\n{cpf}",
  "{\n}",
  "{constructor} {__proto__} {toString}",
  "\\{nome\\}",
  "{{agenda} {nome}}",
];

const URL_CORPUS = [
  "http://x", "HTTPS://x", "https://x.com/a", "www.site.com", "WWW.x", "mailto:a@b.c", "TEL:123", "tel:",
  "ftp://x", "javascript:alert(1)", "site.com", "x.com/path", "http//x", "https:/x", "wwwx", "ww.w", "{link}",
  "texto normal", "veja o www", "um link: http", "contato: mailto", "a@b.com",
];

type Front = {
  unknownVars: (t: string, allowed: readonly string[]) => string[];
  EMAIL_TEMPLATE_VARS: unknown;
  EMAIL_TEMPLATE_LIMITS: Record<string, number>;
  EMAIL_LITERAL_URL_RE: RegExp;
  EMAIL_HIDDEN_CHARS_RE: RegExp;
};

describe.skipIf(!hasFront)("paridade com o espelho do front (SGAFront/src/shared/captacao.ts)", () => {
  let front: Front;
  beforeAll(async () => {
    front = (await import(/* @vite-ignore */ pathToFileURL(FRONT_FILE).href)) as Front;
  });

  it("EMAIL_TEMPLATE_VARS idênticas (mesmos nomes, ordem, e-mails e campos assunto/corpo)", () => {
    expect(front.EMAIL_TEMPLATE_VARS).toEqual(EMAIL_TEMPLATE_VARS);
  });

  it("limites com os mesmos valores do schema do back (assunto, corpo, corpo do pedido)", () => {
    // Compara valores (não nomes de chave): o contrato é o número que o back aplica.
    expect(Object.values(front.EMAIL_TEMPLATE_LIMITS).sort((a, b) => a - b)).toEqual(
      [EMAIL_SUBJECT_MAX, EMAIL_BODY_MAX, EMAIL_REQUEST_BODY_MAX].sort((a, b) => a - b),
    );
    expect(front.EMAIL_TEMPLATE_LIMITS.subjectMax).toBe(EMAIL_SUBJECT_MAX);
    expect(front.EMAIL_TEMPLATE_LIMITS.bodyMax).toBe(EMAIL_BODY_MAX);
  });

  for (const kind of Object.keys(EMAIL_TEMPLATE_VARS) as (keyof typeof EMAIL_TEMPLATE_VARS)[]) {
    for (const part of ["subject", "body"] as const) {
      it.each(CORPUS)(`unknownVars(${kind}.${part}) concorda com o back: %j`, (text) => {
        const allowed = EMAIL_TEMPLATE_VARS[kind][part];
        expect(bare(front.unknownVars(text, allowed))).toEqual(unknownVars(text, allowed));
      });
    }
  }

  it.each(URL_CORPUS)("URL literal: mesma decisão do back para %j", (text) => {
    expect(front.EMAIL_LITERAL_URL_RE.test(text)).toBe(LITERAL_URL_RE.test(text));
  });

  it("caracteres invisíveis/bidi: mesma decisão do back na faixa U+2000-206F, BOM e vizinhos", () => {
    const points = [...Array.from({ length: 0x70 }, (_, i) => 0x2000 + i), 0xfeff, 0xfefe, 0xff00, 0x00ad];
    for (const cp of points) {
      const text = `a${String.fromCodePoint(cp)}b`;
      expect(front.EMAIL_HIDDEN_CHARS_RE.test(text), `U+${cp.toString(16)}`).toBe(HIDDEN_CHARS_RE.test(text));
    }
    expect(front.EMAIL_HIDDEN_CHARS_RE.test("texto comum com acentuação")).toBe(false);
  });
});
