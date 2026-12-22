import { describe, expect, it, vi } from "vitest";
import { paraRegistroEspelho, type RegistroEspelho } from "../domain/hemovidaDoador.ts";
import type { FiltroEspelho } from "./hemovidaDoadoresPorts.ts";
import { createLerDadosPrefill, createListarDoadores, HEMOVIDA_TIMEZONE } from "./hemovidaDonors.ts";

// 21/12/2026 01:30 UTC = 20/12/2026 22:30 em Maceió (UTC-3): "hoje" é 2026-12-20 no fuso do hemocentro.
const AGORA = new Date("2026-12-21T01:30:00Z");

const reg = (registro: string, over: Partial<Parameters<typeof paraRegistroEspelho>[0]> = {}): RegistroEspelho =>
  paraRegistroEspelho({
    registro, nome: `DOADOR ${registro}`, dtNasc: "1990-12-21", celular: "79999887766", tipoSanguineo: "O+",
    doacoes: 3, doacoes365: 1, ultimaDoacao: "2026-10-01", proximaDoacao: "2026-12-20", ...over,
  }, "79");

function setup(registros: RegistroEspelho[], ajustes = new Map<string, string>(), contatos = new Map<string, { contatadoEm: Date }>()) {
  const filtros: Array<FiltroEspelho | undefined> = [];
  const listar = createListarDoadores({
    espelho: { contar: async () => registros.length, listar: vi.fn(async (f?: FiltroEspelho) => (filtros.push(f), registros)) },
    ajustes: { ajustesTelefone: async () => ajustes, contatos: async () => contatos },
    clock: { now: () => AGORA },
    timeZone: HEMOVIDA_TIMEZONE,
    dddPadrao: () => "79",
  });
  return { listar, filtros };
}

describe("createListarDoadores (leitura do espelho)", () => {
  it("deriva situação/dias/idade com o hoje do fuso do hemocentro; documento nunca sai", async () => {
    const { listar, filtros } = setup([
      reg("1", { proximaDoacao: "2026-12-20" }),
      reg("2", { proximaDoacao: "2026-12-27" }),
      reg("3", { proximaDoacao: "2026-12-28", dtNasc: null }),
    ]);
    const [a, b, c] = await listar(5);
    expect(filtros).toEqual([undefined]);
    expect(a).toMatchObject({ registro: "1", situacao: "INTERVALO CUMPRIDO", diasParaRetorno: 0, idade: 35, documento: "" });
    expect(b).toMatchObject({ situacao: "PROXIMO DO RETORNO", diasParaRetorno: 7 });
    expect(c).toMatchObject({ situacao: "AGUARDANDO INTERVALO", diasParaRetorno: 8, idade: null });
    expect(a).toMatchObject({ telefoneStatus: "ok", whatsapp: "5579999887766", contatado: false, contatadoEm: null });
  });

  it("ajuste de telefone da empresa sobrepõe o do legado (status manual) e contatos marcam contatado", async () => {
    const contatadoEm = new Date("2026-12-01T10:00:00Z");
    const { listar } = setup([reg("1"), reg("2", { celular: "3214-5566" })], new Map([["2", "79 98888-7777"]]), new Map([["1", { contatadoEm }]]));
    const [a, b] = await listar(5);
    expect(a).toMatchObject({ contatado: true, contatadoEm: contatadoEm.toISOString() });
    expect(b).toMatchObject({
      telefoneOriginal: "3214-5566", telefoneNumero: "79988887777", telefoneStatus: "manual",
      telefoneMotivo: "número corrigido manualmente", whatsapp: "5579988887777",
    });
  });

  it("com filtros: pré-filtro do banco (tipos, faixa da situação, busca/ddd + ajustados) e filtro exato na aplicação", async () => {
    const { listar, filtros } = setup(
      [reg("1", { nome: "ANA" }), reg("2", { nome: "BIA" }), reg("3", { nome: "ANA FORA", proximaDoacao: "2027-02-01" })],
      new Map([["9", "79999990000"]]),
    );
    const out = await listar(5, { tipos: ["O+", "O-"], situacao: "INTERVALO CUMPRIDO", search: "ana", ddd: "79" });
    expect(filtros[0]).toEqual({
      tipos: ["O+", "O-"], proximaAte: "2026-12-20", semProxima: false, busca: "ana", ddd: "79", sempreIncluir: ["9"],
    });
    expect(out.map((d) => d.registro)).toEqual(["1"]);
  });

  it("faixas das outras situações e registros (convocação de selecionados)", async () => {
    const { listar, filtros } = setup([]);
    await listar(5, { situacao: "PROXIMO DO RETORNO" });
    await listar(5, { situacao: "AGUARDANDO INTERVALO" });
    await listar(5, { registros: ["1", "2"] });
    expect(filtros).toEqual([
      { proximaApos: "2026-12-20", proximaAte: "2026-12-27", semProxima: false },
      { proximaApos: "2026-12-27", semProxima: true },
      { registros: ["1", "2"] },
    ]);
  });
});

describe("createLerDadosPrefill (link da convocação)", () => {
  function setupPrefill(registros: RegistroEspelho[], ajustes = new Map<string, string>()) {
    const filtros: Array<FiltroEspelho | undefined> = [];
    const ajustesTelefone = vi.fn(async () => ajustes);
    const ler = createLerDadosPrefill({
      espelho: { contar: async () => registros.length, listar: vi.fn(async (f?: FiltroEspelho) => (filtros.push(f), registros)) },
      ajustes: { ajustesTelefone, contatos: async () => new Map() },
      dddPadrao: () => "79",
    });
    return { ler, filtros, ajustesTelefone };
  }

  it("lê só o registro pedido: nome, telefone do espelho e nascimento (sem documento/e-mail)", async () => {
    const { ler, filtros, ajustesTelefone } = setupPrefill([reg("1")]);
    expect(await ler(5, "1")).toEqual({ nome: "DOADOR 1", telefone: "79999887766", dataNascimento: "1990-12-21" });
    expect(filtros).toEqual([{ registros: ["1"] }]);
    expect(ajustesTelefone).toHaveBeenCalledWith(5);
  });

  it("telefone ajustado pela empresa vence o do legado (mesma regra da lista)", async () => {
    const { ler } = setupPrefill([reg("2", { celular: "3214-5566" })], new Map([["2", "79 98888-7777"]]));
    expect((await ler(5, "2"))?.telefone).toBe("79988887777");
  });

  it("doador fora do espelho => null", async () => {
    expect(await setupPrefill([]).ler(5, "9")).toBeNull();
    expect(await setupPrefill([reg("8")]).ler(5, "9")).toBeNull();
  });
});
