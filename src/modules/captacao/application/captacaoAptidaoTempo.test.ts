import { describe, it, expect, vi } from "vitest";
import { verificarAptidaoTempo } from "./captacaoAptidaoTempo.ts";

const HOJE = "2026-12-21";
const HASHER = (cpf: string) => `h:${cpf}`;
const row = (o: Record<string, unknown> = {}) =>
  ({
    registro: "1",
    nome: "MARIA DA SILVA",
    dtNasc: "1990-05-10",
    proximaDoacao: "2027-01-15",
    cpfHash: HASHER("52998224725"),
    maeMascarada: null,
    ...o,
  }) as never;
const deps = (ler: () => Promise<never[]>, demo = false, hasher: ((c: string) => string) | null = HASHER) => ({ demo: () => demo, ler, hoje: () => HOJE, hasher: () => hasher });
const IN = { nome: "Maria da Silva", birthDate: "1990-05-10", cpf: "52998224725" };

describe("verificarAptidaoTempo", () => {
  it("responde com a situação do Hemovida", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row()]));
    expect(r).toEqual({ found: true, status: "INAPTO_TEMPO", proximaDoacao: "2027-01-15", semCpfNoBanco: false, maeMascarada: null });
  });
  it("sem CPF no cadastro, devolve o nome da mãe só mascarado", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row({ cpfHash: "", maeMascarada: "A** D* C****" })]));
    expect(r.semCpfNoBanco).toBe(true);
    expect(r.maeMascarada).toBe("A** D* C****");
    expect(JSON.stringify(r)).not.toContain("COSTA");
  });
  it("com CPF no cadastro, não devolve o nome da mãe", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row({ maeMascarada: "A** D* C****" })]));
    expect(r.semCpfNoBanco).toBe(false);
    expect(r.maeMascarada).toBeNull();
  });
  it("modo demo não responde por pessoa real", async () => {
    const ler = vi.fn(async () => [row()] as never[]);
    expect((await verificarAptidaoTempo(IN, deps(ler, true))).found).toBe(false);
    expect(ler).not.toHaveBeenCalled();
  });
  it("linha ainda não conferida pelo sync (cpf_hash NULL) é ignorada: não vira \"sem CPF no banco\"", async () => {
    const r = await verificarAptidaoTempo(IN, deps(async () => [row({ cpfHash: null })]));
    expect(r).toEqual({ found: false, status: null, proximaDoacao: null, semCpfNoBanco: false, maeMascarada: null });
  });
  it("sem CAPTACAO_PEPPER (sem hasher) => não encontrado, sem ler o espelho", async () => {
    const ler = vi.fn(async () => [row()] as never[]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await verificarAptidaoTempo(IN, deps(ler, false, null))).found).toBe(false);
    expect(ler).not.toHaveBeenCalled();
    warn.mockRestore();
  });
  it("CPF informado diferente do hash do cadastro => não encontrado", async () => {
    const r = await verificarAptidaoTempo({ ...IN, cpf: "11144477735" }, deps(async () => [row()]));
    expect(r.found).toBe(false);
  });
  it("Hemovida fora do ar => não encontrado, sem PII no log", async () => {
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await verificarAptidaoTempo(IN, deps(async () => { throw new Error("falhou Maria 52998224725"); }));
    expect(r.found).toBe(false);
    expect(JSON.stringify(err.mock.calls)).not.toContain("52998224725");
    err.mockRestore();
  });
});
