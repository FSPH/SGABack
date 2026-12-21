import { describe, expect, it, vi } from "vitest";
import { CaptacaoError } from "./captacaoErrors.ts";
import { createPrefillConvocacao, type PrefillConvocacaoDeps } from "./convocacaoPrefill.ts";

const AGORA = new Date("2026-12-21T12:00:00.000Z");
const TOKEN = "A".repeat(43);

function setup(over: Partial<PrefillConvocacaoDeps> = {}) {
  const deps: PrefillConvocacaoDeps = {
    conversas: { buscar: vi.fn(async () => ({ registro: "R1", agendaSlug: "doacao-centro" })) },
    doador: vi.fn(async () => ({ nome: "ANA SOUZA", telefone: "79999887766", dataNascimento: "1990-12-21" })),
    clock: { now: () => AGORA },
    bemFormado: (t) => t.length === 43,
    hash: (t) => `h(${t})`,
    ...over,
  };
  return { deps, prefill: createPrefillConvocacao(deps) };
}

async function erro(p: Promise<unknown>) {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(CaptacaoError);
  return e as CaptacaoError;
}

describe("prefillConvocacao", () => {
  it("conversa do hash na empresa do caminho (link ainda válido): agenda + nome/telefone/nascimento do espelho", async () => {
    const { prefill, deps } = setup();
    expect(await prefill(4, TOKEN)).toEqual({
      agendaSlug: "doacao-centro",
      prefill: { name: "ANA SOUZA", phone: "79999887766", birthDate: "1990-12-21" },
    });
    expect(deps.conversas.buscar).toHaveBeenCalledWith(4, `h(${TOKEN})`, AGORA);
    expect(deps.doador).toHaveBeenCalledWith(4, "R1");
  });

  it("doador fora do espelho => 200 com prefill vazio; campos ausentes não saem", async () => {
    expect(await setup({ doador: async () => null }).prefill(4, TOKEN)).toEqual({ agendaSlug: "doacao-centro", prefill: {} });
    expect((await setup({ doador: async () => ({ nome: "BIA", telefone: "", dataNascimento: null }) }).prefill(4, TOKEN)).prefill).toEqual({ name: "BIA" });
  });

  it("token mal formado, inexistente/expirado/de outra empresa ou convocação sem agenda => o MESMO 404 LINK_INVALIDO", async () => {
    const corpos: unknown[] = [];
    const casos = [
      setup().prefill(4, "curto"),
      setup({ conversas: { buscar: async () => null } }).prefill(4, TOKEN),
      setup({ conversas: { buscar: async () => ({ registro: "R1", agendaSlug: null }) } }).prefill(4, TOKEN),
    ];
    for (const p of casos) {
      const e = await erro(p);
      corpos.push([e.status, e.code, e.message, e.fields, e.extra]);
    }
    expect(corpos).toEqual(Array(3).fill([404, "LINK_INVALIDO", "Link inválido ou expirado", undefined, undefined]));
  });

  it("token mal formado não consulta o banco", async () => {
    const { prefill, deps } = setup();
    await erro(prefill(4, "lixo"));
    expect(deps.conversas.buscar).not.toHaveBeenCalled();
  });
});
