import { describe, expect, it } from "vitest";
import { gerarDemo, demoDoadoresFonte } from "./demoDoadoresFonte.ts";
import { paraDoadorOrigem, type HemovidaDoacaoRow } from "./hemovidaDoacaoRow.ts";

const row = (over: Partial<HemovidaDoacaoRow> = {}): HemovidaDoacaoRow => ({
  registro: 123, doador: "MARIA", Proxima_Doacao: new Date("2026-12-20T00:00:00Z"), dtnasc: new Date("1990-05-10T00:00:00Z"),
  celular: "79999887766", Ndoacao: 4, doacao365: null, grupoabo: "AB", fatorrh: "N",
  dtatend: new Date("2026-09-20T10:00:00Z"), Ultima_Doacao: new Date("2026-09-20T00:00:00Z"), ...over,
});

describe("paraDoadorOrigem (linha do legado -> domínio)", () => {
  it("registro em texto, datas como chave do dia (UTC do mssql), tipo normalizado, nulos com padrão", () => {
    expect(paraDoadorOrigem(row(), (c) => c)).toEqual({
      registro: "123", nome: "MARIA", dtNasc: "1990-05-10", celular: "79999887766", tipoSanguineo: "AB-",
      doacoes: 4, doacoes365: 0, ultimaDoacao: "2026-09-20", proximaDoacao: "2026-12-20",
      cpfHash: "", maeMascarada: null, atendidoEm: new Date("2026-09-20T10:00:00Z").getTime(),
    });
    expect(paraDoadorOrigem(row({ doador: null, celular: null, Ndoacao: null, dtnasc: null, Proxima_Doacao: null, Ultima_Doacao: null, dtatend: null })))
      .toMatchObject({ nome: "", celular: "", doacoes: 0, dtNasc: null, proximaDoacao: null, ultimaDoacao: null, atendidoEm: null });
  });

  it("nunca carrega documento nem nome da mãe em claro: só HMAC do CPF e nome mascarado", () => {
    const hasher = (cpf: string) => `h:${cpf}`;
    const o = paraDoadorOrigem({ ...row(), documento: "CPF 529.982.247-25", nomemae: "Ana da Costa" }, hasher);
    expect(o).not.toHaveProperty("documento");
    expect(o).not.toHaveProperty("nomemae");
    expect(o.cpfHash).toBe("h:52998224725");
    expect(o.maeMascarada).toBe("A** D* C****");
    expect(JSON.stringify(o)).not.toContain("COSTA");
  });
  it("RG (sem CPF válido) => \"\" (conferido, sem CPF); sem pepper => null (não conferido)", () => {
    expect(paraDoadorOrigem({ ...row(), documento: "1029296" }, (c) => c).cpfHash).toBe("");
    expect(paraDoadorOrigem({ ...row(), documento: "52998224725" }, null).cpfHash).toBeNull();
  });
});

describe("demoDoadoresFonte (HEMOVIDA_DEMO=1)", () => {
  it("140 doadores determinísticos (seed 42) relativos a hoje, sem documento", async () => {
    const hoje = new Date("2026-12-21T12:00:00Z");
    const a = gerarDemo(hoje);
    expect(a).toHaveLength(140);
    expect(gerarDemo(hoje)).toEqual(a);
    expect(a[0]).not.toHaveProperty("documento");
    const doadores = await demoDoadoresFonte.buscar();
    expect(doadores).toHaveLength(140);
    expect(new Set(doadores.map((d) => d.registro)).size).toBe(140);
    expect(doadores.every((d) => /^(A|B|AB|O)[+-]$/.test(d.tipoSanguineo))).toBe(true);
  });
});
