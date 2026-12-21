import { describe, it, expect } from "vitest";
import { AptidaoTempoSchema, casarDoador, mascararNomeMae, cpfDoDocumento, nomesCompativeis, type CandidatoAptidao } from "./aptidaoTempo.ts";

const CPF = "52998224725";
/** HMAC do CPF no espelho (aqui, um valor opaco qualquer). */
const CHAVE = "hash-cpf-maria";
const cand = (o: Partial<CandidatoAptidao> = {}): CandidatoAptidao => ({
  nome: "MARIA JOSÉ DA SILVA",
  nascimento: "1990-05-10",
  cpfChave: CHAVE,
  maeMascarada: null,
  situacao: "INTERVALO CUMPRIDO",
  proximaDoacao: null,
  ...o,
});
const IN = { nome: "Maria da Silva", birthDate: "1990-05-10", cpfChave: CHAVE };

describe("cpfDoDocumento", () => {
  it("extrai CPF válido de texto misto e ignora RG/CPF inválido", () => {
    expect(cpfDoDocumento("CPF 529.982.247-25")).toBe(CPF);
    expect(cpfDoDocumento("Doc. 1029296")).toBeNull();
    expect(cpfDoDocumento("11111111111")).toBeNull();
    expect(cpfDoDocumento(null)).toBeNull();
  });
});

describe("mascararNomeMae", () => {
  it("mantém a 1ª letra de cada palavra e mascara o resto", () => {
    expect(mascararNomeMae("Maria da  Silva")).toBe("M**** D* S****");
  });
  it("vazio ou nulo vira null", () => {
    expect(mascararNomeMae("  ")).toBeNull();
    expect(mascararNomeMae(null)).toBeNull();
  });
  it("limita a 120 caracteres", () => {
    expect(mascararNomeMae("A".repeat(300))?.length).toBe(120);
  });
});

describe("nomesCompativeis", () => {
  it("ignora acento/caixa e aceita nome do meio omitido", () => {
    expect(nomesCompativeis("maria jose da silva", "MARIA JOSÉ DA SILVA")).toBe(true);
    expect(nomesCompativeis("Maria Silva", "Maria José da Silva")).toBe(true);
  });
  it("rejeita sobrenome diferente ou nome único", () => {
    expect(nomesCompativeis("Maria Souza", "Maria José da Silva")).toBe(false);
    expect(nomesCompativeis("Maria", "Maria José da Silva")).toBe(false);
  });
});

describe("casarDoador", () => {
  it("apto por CPF", () => {
    expect(casarDoador([cand()], IN)).toEqual({ found: true, status: "APTO", proximaDoacao: null, semCpfNoBanco: false, maeMascarada: null });
  });
  it("inapto por tempo traz a próxima doação", () => {
    const r = casarDoador([cand({ situacao: "AGUARDANDO INTERVALO", proximaDoacao: "2027-01-15" })], IN);
    expect(r).toMatchObject({ found: true, status: "INAPTO_TEMPO", proximaDoacao: "2027-01-15" });
  });
  it("sem CPF no banco: casa por nome e nascimento e marca semCpfNoBanco", () => {
    const r = casarDoador([cand({ cpfChave: null })], IN);
    expect(r).toMatchObject({ found: true, status: "APTO", semCpfNoBanco: true });
  });
  it("CPF informado diferente do cadastrado => não encontrado (sem oráculo)", () => {
    expect(casarDoador([cand()], { ...IN, cpfChave: "hash-outra-pessoa" }).found).toBe(false);
    expect(casarDoador([cand()], { nome: IN.nome, birthDate: IN.birthDate }).found).toBe(false);
  });
  it("nascimento diferente ou nome diferente => não encontrado", () => {
    expect(casarDoador([cand()], { ...IN, birthDate: "1991-05-10" }).found).toBe(false);
    expect(casarDoador([cand()], { ...IN, nome: "Joana Pereira" }).found).toBe(false);
  });
  it("ambíguo sem CPF para desempatar => não encontrado; CPF desempata", () => {
    const a = cand({ cpfChave: null });
    const b = cand({ cpfChave: null });
    expect(casarDoador([a, b], IN).found).toBe(false);
    expect(casarDoador([a, cand()], IN)).toMatchObject({ found: true, semCpfNoBanco: false });
  });
});

describe("AptidaoTempoSchema", () => {
  it("normaliza CPF e rejeita CPF/data inválidos e campos extras", () => {
    expect(AptidaoTempoSchema.parse({ nome: "Maria Silva", birthDate: "1990-05-10", cpf: "529.982.247-25" }).cpf).toBe(CPF);
    expect(AptidaoTempoSchema.safeParse({ nome: "Maria Silva", birthDate: "1990-05-10", cpf: "123" }).success).toBe(false);
    expect(AptidaoTempoSchema.safeParse({ nome: "Maria Silva", birthDate: "2999-01-01" }).success).toBe(false);
    expect(AptidaoTempoSchema.safeParse({ nome: "Maria Silva", birthDate: "1990-05-10", x: 1 }).success).toBe(false);
  });
});
