import { describe, expect, it } from "vitest";
import {
  QUEDA_MAXIMA,
  avaliarFrescor,
  avaliarNovaCarga,
  calcularIdade,
  deduplicarPorRegistro,
  diasParaRetorno,
  faixaDiasSituacao,
  paraRegistroEspelho,
  situacaoRetorno,
  tipoSanguineo,
  type DoadorOrigem,
} from "./hemovidaDoador.ts";

const origem = (registro: string, atendidoEm: number | null, over: Partial<DoadorOrigem> = {}): DoadorOrigem => ({
  registro, nome: `DOADOR ${registro}`, dtNasc: null, celular: "79999887766", tipoSanguineo: "O+",
  doacoes: 1, doacoes365: 0, ultimaDoacao: null, proximaDoacao: null, atendidoEm, ...over,
});

describe("tipoSanguineo: normalização do fator Rh (mesma regra do estoque de bolsas)", () => {
  it.each([
    ["NEG", "-"], ["Neg", "-"], ["N", "-"], ["Negativo", "-"], ["negativo", "-"], ["-", "-"],
    ["POS", "+"], ["Pos", "+"], ["P", "+"], ["Positivo", "+"], ["+", "+"],
  ])("fatorrh=%s vira %s", (fatorrh, esperado) => {
    expect(tipoSanguineo("A", fatorrh)).toBe(`A${esperado}`);
  });

  it("grupo vazio/nulo vira tipo vazio (não vaza para outro tipo); os 8 tipos saem certos", () => {
    expect(tipoSanguineo("", "NEG")).toBe("");
    expect(tipoSanguineo(null, null)).toBe("");
    expect(tipoSanguineo(" ab ", null)).toBe("AB+");
    const pares = [["A", "POS"], ["A", "NEG"], ["B", "POS"], ["B", "NEG"], ["AB", "POS"], ["AB", "NEG"], ["O", "POS"], ["O", "NEG"]];
    expect(pares.map(([a, r]) => tipoSanguineo(a, r))).toEqual(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
  });
});

describe("deduplicarPorRegistro", () => {
  it("um por registro, mantendo o atendimento mais recente; linha sem data só fica se não houver outra com data", () => {
    const out = deduplicarPorRegistro([
      origem("1", 100, { nome: "VELHO" }),
      origem("1", 300, { nome: "NOVO" }),
      origem("1", 200, { nome: "MEIO" }),
      origem("2", null, { nome: "SEM DATA" }),
      origem("2", 50, { nome: "COM DATA" }),
      origem("3", null, { nome: "SO SEM DATA" }),
      origem("3", null, { nome: "OUTRA SEM DATA" }),
    ]);
    expect(out.map((d) => [d.registro, d.nome])).toEqual([["1", "NOVO"], ["2", "COM DATA"], ["3", "SO SEM DATA"]]);
    expect(out[0]).not.toHaveProperty("atendidoEm");
  });
});

describe("paraRegistroEspelho", () => {
  it("normaliza o telefone do legado com o DDD padrão e monta ddd/busca", () => {
    const r = paraRegistroEspelho(origem("42", 1, { nome: "Maria Souza", celular: "99876-5432" }), "79");
    expect(r).toMatchObject({
      registro: "42", telefoneOriginal: "99876-5432", telefoneNumero: "79998765432", telefoneFormatado: "(79) 99876-5432",
      telefoneStatus: "corrigido", whatsapp: "5579998765432", ddd: "79",
    });
    expect(r.busca).toContain("maria souza");
    expect(r.busca).toContain("42");
    expect(r.busca).toContain("(79) 99876-5432");
    expect(r.busca).toContain("99876-5432");
    expect(r).not.toHaveProperty("documento");
  });

  it("telefone inválido: sem whatsapp e ddd vazio", () => {
    const r = paraRegistroEspelho(origem("1", 1, { celular: "9999" }), "79");
    expect(r.telefoneStatus).toBe("invalido");
    expect(r.whatsapp).toBe("");
    expect(r.ddd).toBe("");
  });
});

describe("derivações na leitura (hoje por parâmetro)", () => {
  const HOJE = "2026-12-21";

  it("diasParaRetorno: diferença em dias (null sem data), atravessando mês/ano", () => {
    expect(diasParaRetorno(null, HOJE)).toBeNull();
    expect(diasParaRetorno("2026-12-21", HOJE)).toBe(0);
    expect(diasParaRetorno("2026-12-20", HOJE)).toBe(-1);
    expect(diasParaRetorno("2027-01-04", HOJE)).toBe(14);
  });

  it("situacaoRetorno: <= hoje cumprido; até hoje+7 próximo; depois (ou sem data) aguardando", () => {
    expect(situacaoRetorno("2026-12-01", HOJE)).toBe("INTERVALO CUMPRIDO");
    expect(situacaoRetorno(HOJE, HOJE)).toBe("INTERVALO CUMPRIDO");
    expect(situacaoRetorno("2026-12-22", HOJE)).toBe("PROXIMO DO RETORNO");
    expect(situacaoRetorno("2026-12-28", HOJE)).toBe("PROXIMO DO RETORNO");
    expect(situacaoRetorno("2026-12-29", HOJE)).toBe("AGUARDANDO INTERVALO");
    expect(situacaoRetorno(null, HOJE)).toBe("AGUARDANDO INTERVALO");
  });

  it("faixaDiasSituacao é equivalente a situacaoRetorno para qualquer dia (fonte única do filtro no banco)", () => {
    const dentro = (dias: number | null, f: ReturnType<typeof faixaDiasSituacao>) =>
      dias == null ? f.semData : (f.apos == null || dias > f.apos) && (f.ate == null || dias <= f.ate);
    for (const situacao of ["INTERVALO CUMPRIDO", "PROXIMO DO RETORNO", "AGUARDANDO INTERVALO"] as const) {
      const f = faixaDiasSituacao(situacao);
      for (let dias = -30; dias <= 30; dias++) {
        const prox = new Date(Date.parse(`${HOJE}T00:00:00Z`) + dias * 86_400_000).toISOString().slice(0, 10);
        expect(dentro(dias, f), `${situacao} ${dias}`).toBe(situacaoRetorno(prox, HOJE) === situacao);
      }
      expect(dentro(null, f)).toBe(situacaoRetorno(null, HOJE) === situacao);
    }
  });

  it("calcularIdade: aniversário conta no próprio dia; nula sem data ou com data futura", () => {
    expect(calcularIdade("1990-12-21", HOJE)).toBe(36);
    expect(calcularIdade("1990-12-22", HOJE)).toBe(35);
    expect(calcularIdade("1990-11-30", HOJE)).toBe(36);
    expect(calcularIdade(null, HOJE)).toBeNull();
    expect(calcularIdade("2027-01-01", HOJE)).toBeNull();
  });
});

describe("avaliarNovaCarga (guarda contra origem vazia/queda suspeita)", () => {
  it("espelho vazio aceita qualquer carga não vazia; origem vazia ou queda acima do limite aborta", () => {
    expect(avaliarNovaCarga(0, 10)).toBeNull();
    expect(avaliarNovaCarga(0, 1)).toBeNull();
    expect(avaliarNovaCarga(1000, 0)).toBe("ORIGEM_VAZIA");
    expect(avaliarNovaCarga(1000, 1000 * (1 - QUEDA_MAXIMA))).toBeNull();
    expect(avaliarNovaCarga(1000, 1000 * (1 - QUEDA_MAXIMA) - 1)).toBe("QUEDA_SUSPEITA");
    expect(avaliarNovaCarga(1000, 1500)).toBeNull();
  });

  it("1ª carga (espelho vazio) com origem vazia aborta como ORIGEM_VAZIA: não grava SUCESSO com 0 nem libera a convocação", () => {
    expect(avaliarNovaCarga(0, 0)).toBe("ORIGEM_VAZIA");
  });
});

describe("avaliarFrescor", () => {
  const agora = new Date("2026-12-21T12:00:00Z");
  const limites = { avisoMs: 30 * 60_000, bloqueioMs: 24 * 3_600_000 };

  it("nunca sincronizou: desatualizado e convocação bloqueada (NUNCA)", () => {
    expect(avaliarFrescor(null, agora, limites)).toEqual({ defasagemSegundos: null, desatualizado: true, bloqueio: "NUNCA" });
  });

  it("recente: ok; passou do aviso: desatualizado; passou do teto: bloqueado (VENCIDO); limite exato não bloqueia", () => {
    expect(avaliarFrescor(new Date(agora.getTime() - 60_000), agora, limites)).toEqual({ defasagemSegundos: 60, desatualizado: false, bloqueio: null });
    expect(avaliarFrescor(new Date(agora.getTime() - 31 * 60_000), agora, limites)).toMatchObject({ desatualizado: true, bloqueio: null });
    expect(avaliarFrescor(new Date(agora.getTime() - limites.bloqueioMs), agora, limites).bloqueio).toBeNull();
    expect(avaliarFrescor(new Date(agora.getTime() - limites.bloqueioMs - 1), agora, limites).bloqueio).toBe("VENCIDO");
  });

  it("relógio adiantado no banco (sucesso no futuro) não dá defasagem negativa", () => {
    expect(avaliarFrescor(new Date(agora.getTime() + 5_000), agora, limites).defasagemSegundos).toBe(0);
  });
});
