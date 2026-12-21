import { describe, it, expect, vi } from "vitest";
import { verificarAptidaoTempo } from "./captacaoAptidaoTempo.ts";

const HOJE = "2026-12-21";
const row = (o: Record<string, unknown> = {}) =>
  ({
    registro: 1,
    doador: "MARIA DA SILVA",
    dtnasc: new Date("1990-05-10T00:00:00Z"),
    documento: "52998224725",
    nomemae: null,
    Ultima_Doacao: new Date("2026-10-01T00:00:00Z"),
    Proxima_Doacao: new Date("2027-01-15T00:00:00Z"),
    ...o,
  }) as never;
const deps = (ler: () => Promise<never[]>, demo = false) => ({ demo: () => demo, ler, hoje: () => HOJE });
const IN = { nome: "Maria da Silva", birthDate: "1990-05-10", cpf: "52998224725" };

describe("verificarAptidaoTempo", () => {
  it("responde com a situação do Hemovida", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row()]));
    expect(r).toEqual({ found: true, status: "INAPTO_TEMPO", proximaDoacao: "2027-01-15", semCpfNoBanco: false, maeMascarada: null });
  });
  it("sem CPF no cadastro, devolve o nome da mãe só mascarado", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row({ documento: "1029296", nomemae: "Ana da Costa" })]));
    expect(r.semCpfNoBanco).toBe(true);
    expect(r.maeMascarada).toBe("A** D* C****");
    expect(JSON.stringify(r)).not.toContain("COSTA");
  });
  it("com CPF no cadastro, não devolve o nome da mãe", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row({ nomemae: "Ana da Costa" })]));
    expect(r.semCpfNoBanco).toBe(false);
    expect(r.maeMascarada).toBeNull();
  });
  it("modo demo não responde por pessoa real", async () => {
    const ler = vi.fn(async () => [row()] as never[]);
    expect((await verificarAptidaoTempo(IN, deps(ler, true))).found).toBe(false);
    expect(ler).not.toHaveBeenCalled();
  });
  it("Hemovida fora do ar => não encontrado, sem PII no log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await verificarAptidaoTempo(IN, deps(async () => { throw new Error("falhou Maria 52998224725"); }));
    expect(r.found).toBe(false);
    expect(JSON.stringify(err.mock.calls)).not.toContain("52998224725");
    err.mockRestore();
  });
});
