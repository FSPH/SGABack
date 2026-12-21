import { describe, expect, it } from "vitest";
import type { HemovidaDoadorDto } from "../domain/hemovida.ts";
import { contarDoadores, filtrarDoadores, paginar } from "./hemovidaDoadoresConsulta.ts";

function doador(registro: string, over: Partial<HemovidaDoadorDto> = {}): HemovidaDoadorDto {
  return {
    registro, nome: `DOADOR ${registro}`, documento: "", idade: 30, tipoSanguineo: "A+",
    doacoes: 1, doacoes365: 0, ultimaDoacao: null, proximaDoacao: null,
    diasParaRetorno: 0, situacao: "INTERVALO CUMPRIDO",
    telefoneOriginal: "79999887766", telefoneNumero: "79999887766", telefoneFormatado: "(79) 99988-7766",
    telefoneStatus: "ok", telefoneMotivo: "", whatsapp: "5579999887766",
    contatado: false, contatadoEm: null, ...over,
  };
}

const ids = (l: HemovidaDoadorDto[]) => l.map((d) => d.registro);

describe("filtrarDoadores", () => {
  const base = [
    doador("1", { nome: "ANA SILVA", tipoSanguineo: "A+" }),
    doador("2", { nome: "BIA", tipoSanguineo: "O-", situacao: "PROXIMO DO RETORNO", contatado: true }),
    doador("3", { nome: "CAIO", tipoSanguineo: "B-", whatsapp: "", telefoneStatus: "fixo", telefoneNumero: "7932145566" }),
    doador("4", { nome: "DANI", tipoSanguineo: "AB+", telefoneNumero: "75981234567", telefoneFormatado: "(75) 98123-4567", telefoneOriginal: "75 98123-4567" }),
  ];

  it("sem filtro devolve tudo; vários tipos fazem união", () => {
    expect(ids(filtrarDoadores(base, {}))).toEqual(["1", "2", "3", "4"]);
    expect(ids(filtrarDoadores(base, { tipos: ["A+", "O-"] }))).toEqual(["1", "2"]);
    expect(ids(filtrarDoadores(base, { tipos: [] }))).toEqual(["1", "2", "3", "4"]);
  });

  it("situação, Rh negativo, DDD e registros", () => {
    expect(ids(filtrarDoadores(base, { situacao: "PROXIMO DO RETORNO" }))).toEqual(["2"]);
    expect(ids(filtrarDoadores(base, { rhNeg: true }))).toEqual(["2", "3"]);
    expect(ids(filtrarDoadores(base, { ddd: "75" }))).toEqual(["4"]);
    expect(ids(filtrarDoadores(base, { registros: ["4", "1", "99"] }))).toEqual(["1", "4"]);
    expect(ids(filtrarDoadores(base, { registros: [] }))).toEqual([]);
  });

  it("telGroup tem precedência sobre telStatus", () => {
    expect(ids(filtrarDoadores(base, { telGroup: "prontos" }))).toEqual(["1", "2", "4"]);
    expect(ids(filtrarDoadores(base, { telGroup: "ajuste" }))).toEqual(["3"]);
    expect(ids(filtrarDoadores(base, { telStatus: "fixo" }))).toEqual(["3"]);
    expect(ids(filtrarDoadores(base, { telGroup: "prontos", telStatus: "fixo" }))).toEqual(["1", "2", "4"]);
  });

  it("contatados: esconder ou só eles", () => {
    expect(ids(filtrarDoadores(base, { hideContacted: true }))).toEqual(["1", "3", "4"]);
    expect(ids(filtrarDoadores(base, { onlyContacted: true }))).toEqual(["2"]);
  });

  it("busca em nome (minúsculo), registro, telefone formatado e original", () => {
    expect(ids(filtrarDoadores(base, { search: "silva" }))).toEqual(["1"]);
    expect(ids(filtrarDoadores([...base, doador("R0", { nome: "EVA" })], { search: "R0" }))).toEqual(["R0"]);
    expect(ids(filtrarDoadores(base, { search: "(75)" }))).toEqual(["4"]);
    expect(ids(filtrarDoadores(base, { search: "75 98123" }))).toEqual(["4"]);
  });
});

describe("contarDoadores", () => {
  it("contadores do topo sobre a base inteira", () => {
    const c = contarDoadores([
      doador("1"),
      doador("2", { whatsapp: "", telefoneStatus: "invalido" }),
      doador("3", { situacao: "PROXIMO DO RETORNO", contatado: true }),
      doador("4", { situacao: "AGUARDANDO INTERVALO", diasParaRetorno: 10, whatsapp: "", telefoneStatus: "corrigido" }),
      doador("5", { situacao: "AGUARDANDO INTERVALO", diasParaRetorno: 21, telefoneStatus: "fixo", whatsapp: "" }),
      doador("6", { situacao: "AGUARDANDO INTERVALO", diasParaRetorno: null }),
    ]);
    expect(c).toEqual({
      CUMPRIDO: 2, PROXIMO: 1, AGUARDANDO: 3, total: 6,
      prontos: 3, ajuste: 1, invalidos: 2, contatados: 1, prontosNoCumprido: 1, mediaDiasAguardando: 16,
    });
    expect(contarDoadores([]).mediaDiasAguardando).toBe(0);
  });
});

describe("paginar", () => {
  it("ordena por nome (pt-BR) antes de recortar; fronteira exata sem página extra; vazio tem 1 página", () => {
    const l = [doador("1", { nome: "ZOE" }), doador("2", { nome: "ana" }), doador("3", { nome: "Bia" }), doador("4", { nome: "Água" })];
    expect(paginar(l, 0, 2).data.map((d) => d.nome)).toEqual(["Água", "ana"]);
    expect(paginar(l, 1, 2)).toMatchObject({ total: 4, page: 1, pageSize: 2, totalPages: 2 });
    expect(paginar(l, 1, 2).data.map((d) => d.nome)).toEqual(["Bia", "ZOE"]);
    expect(paginar([], 0, 50)).toEqual({ data: [], total: 0, page: 0, pageSize: 50, totalPages: 1 });
  });
});
