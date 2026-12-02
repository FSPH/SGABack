import { describe, it, expect } from "vitest";
import { formatCell, sanitizeText, toCsv } from "./csv.ts";

describe("csv", () => {
  it("BOM, separador ';', CRLF e decimal com vírgula", () => {
    const out = toCsv([{ a: "x", b: 1.5, c: null }], [
      { header: "a", value: (r) => r.a },
      { header: "b", value: (r) => r.b },
      { header: "c", value: (r) => r.c },
    ]);
    expect(out.charCodeAt(0)).toBe(0xfeff);
    expect(out.slice(1)).toBe("a;b;c\r\nx;1,5;\r\n");
  });

  it("anti-injection: texto iniciado por = + - @ TAB CR ganha apóstrofo", () => {
    for (const t of ["=1+1", "+cmd", "-2", "@SUM(A1)", "\tx", "\rx"]) {
      expect(sanitizeText(t).startsWith("'")).toBe(true);
    }
    expect(sanitizeText("A001")).toBe("A001");
  });

  it("números negativos não são tratados como texto", () => {
    expect(formatCell(-3.5)).toBe("-3,5");
  });

  it("escapa aspas, ';' e quebras de linha", () => {
    expect(formatCell('a"b')).toBe('"a""b"');
    expect(formatCell("a;b")).toBe('"a;b"');
    expect(formatCell("a\nb")).toBe('"a\nb"');
  });

  it("booleanos e não-finitos", () => {
    expect(formatCell(true)).toBe("sim");
    expect(formatCell(false)).toBe("não");
    expect(formatCell(Infinity)).toBe("");
    expect(formatCell(undefined)).toBe("");
  });

  it("preâmbulo vira linhas '# ' sem quebrar o CSV", () => {
    const out = toCsv([], [{ header: "h", value: () => 1 }], { preamble: ["periodo: 2026-01-01\ninjetado"] });
    expect(out).toContain("# periodo: 2026-01-01 injetado\r\n");
  });
});
