import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HemovidaDoacaoRow } from "../domain/hemovida.ts";

const queryDoadores = vi.fn();
const getAjustesTelefone = vi.fn();
const getContatos = vi.fn();
vi.mock("../infra/hemovida/hemovidaQuery.ts", () => ({ queryDoadores }));
vi.mock("../infra/hemovida/hemovidaAjustes.ts", () => ({ getAjustesTelefone, getContatos }));

const { getDonors } = await import("./hemovidaDonors.ts");

function row(registro: string, grupoabo: string, fatorrh: string | null, over: Partial<HemovidaDoacaoRow> = {}): HemovidaDoacaoRow {
  return {
    registro, doador: `DOADOR ${registro}`, Proxima_Doacao: null, documento: null, dtnasc: null,
    celular: "79999999999", Ndoacao: 1, doacao365: null, grupoabo, fatorrh, dtatend: null,
    Ultima_Doacao: null, Dias_Para_Retorno: null, Situacao_Retorno: "INTERVALO CUMPRIDO",
    ...over,
  };
}

describe("getDonors: normalização do fator Rh (tipoSanguineo)", () => {
  beforeEach(() => {
    getAjustesTelefone.mockResolvedValue(new Map());
    getContatos.mockResolvedValue(new Map());
  });

  it.each([
    ["NEG", "-"], ["Neg", "-"], ["N", "-"], ["Negativo", "-"], ["negativo", "-"], ["-", "-"],
    ["POS", "+"], ["Pos", "+"], ["P", "+"], ["Positivo", "+"], ["+", "+"],
  ])("fatorrh=%s vira %s (mesma regra do estoque de bolsas)", async (fatorrh, esperado) => {
    queryDoadores.mockResolvedValue([row("1", "A", fatorrh)]);
    const [donor] = await getDonors(1);
    expect(donor.tipoSanguineo).toBe(`A${esperado}`);
  });

  it("grupoabo vazio/nulo vira tipoSanguineo vazio (não quebra, não vaza para outro tipo)", async () => {
    queryDoadores.mockResolvedValue([row("1", "", "NEG")]);
    const [donor] = await getDonors(1);
    expect(donor.tipoSanguineo).toBe("");
  });

  it("todos os 8 tipos (ABO x Rh) ficam corretos a partir das grafias reais do legado", async () => {
    queryDoadores.mockResolvedValue([
      row("1", "A", "POS"), row("2", "A", "NEG"),
      row("3", "B", "POS"), row("4", "B", "NEG"),
      row("5", "AB", "POS"), row("6", "AB", "NEG"),
      row("7", "O", "POS"), row("8", "O", "NEG"),
    ]);
    const donors = await getDonors(1);
    expect(donors.map((d) => d.tipoSanguineo)).toEqual(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
  });
});
