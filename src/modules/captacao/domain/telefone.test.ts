import { describe, expect, it } from "vitest";
import { CHAVE_WHATSAPP_VERSAO, chaveCanonicaWhatsapp } from "./telefone.ts";

describe("chaveCanonicaWhatsapp", () => {
  it("13 dígitos (com nono dígito) e 12 dígitos (sem) dão a mesma chave: 55 + DDD + últimos 8", () => {
    expect(chaveCanonicaWhatsapp("5579999998888")).toBe("557999998888");
    expect(chaveCanonicaWhatsapp("557999998888")).toBe("557999998888");
  });

  it.each([
    ["5511987654321", "551187654321"],
    ["551187654321", "551187654321"],
    ["11987654321", "551187654321"],
    ["1187654321", "551187654321"],
    ["+55 (11) 98765-4321", "551187654321"],
    ["557999998888@s.whatsapp.net", "557999998888"],
    // DDD 55 (RS) não se confunde com o DDI
    ["5555999998888", "555599998888"],
    ["55999998888", "555599998888"],
  ])("%s => %s", (entrada, chave) => {
    expect(chaveCanonicaWhatsapp(entrada)).toBe(chave);
  });

  it("fixo (sem nono dígito) também tem chave", () => {
    expect(chaveCanonicaWhatsapp("557932145678")).toBe("557932145678");
  });

  it("número que não normaliza => sem chave", () => {
    for (const n of ["", "123", "5520999998888", "11111111111", "abc"]) expect(chaveCanonicaWhatsapp(n)).toBe("");
  });

  it("versão do algoritmo é 1", () => {
    expect(CHAVE_WHATSAPP_VERSAO).toBe(1);
  });
});
