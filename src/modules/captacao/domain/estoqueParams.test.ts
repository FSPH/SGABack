import { describe, it, expect } from "vitest";
import { ESTOQUE_PARAM_DEFAULTS, FATORES_RH, GRUPOS_ABO, PARAM_FIELDS, editableOf, validateParamOrder } from "./estoqueParams.ts";
import type { ParamUpdate } from "./estoqueParams.ts";

const ok: ParamUpdate = {
  estoque_min: 10,
  estoque_emergencia: 0.5,
  estoque_critico_min: 1,
  estoque_critico_max: 2,
  estoque_alerta_min: 2,
  estoque_alerta_max: 3,
  estoque_ideal: 4,
};

describe("ESTOQUE_PARAM_DEFAULTS", () => {
  it("tem todos os campos editáveis e respeita a ordem das faixas (o CHECK do banco aceita a linha semeada)", () => {
    expect(Object.keys(ESTOQUE_PARAM_DEFAULTS).sort()).toEqual([...PARAM_FIELDS].sort());
    expect(validateParamOrder(ESTOQUE_PARAM_DEFAULTS)).toBeNull();
  });

  it("8 tipos canônicos (A/B/AB/O x +/-)", () => {
    expect(GRUPOS_ABO.flatMap((g) => FATORES_RH.map((f) => `${g}${f}`))).toEqual(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
  });
});

describe("editableOf", () => {
  it("devolve só os campos editáveis", () => {
    expect(editableOf({ id_param: 1, grupoabo: "O", fatorrh: "N", ...ok })).toEqual(ok);
  });
});

describe("validateParamOrder", () => {
  it("aceita faixas em ordem (igualdade permitida)", () => {
    expect(validateParamOrder(ok)).toBeNull();
    expect(validateParamOrder({ ...ok, estoque_emergencia: 1, estoque_critico_min: 1 })).toBeNull();
  });

  it("estoque_min não participa da ordem", () => {
    expect(validateParamOrder({ ...ok, estoque_min: 9999 })).toBeNull();
  });

  it.each([
    ["estoque_emergencia", { estoque_emergencia: 1.5 }],
    ["estoque_critico_min", { estoque_critico_min: 2.1 }],
    ["estoque_critico_max", { estoque_critico_max: 2.1 }],
    ["estoque_alerta_min", { estoque_alerta_min: 3.5 }],
    ["estoque_alerta_max", { estoque_alerta_max: 5 }],
  ] as const)("%s acima do próximo => mensagem citando o campo", (campo, patch) => {
    const msg = validateParamOrder({ ...ok, ...patch });
    expect(msg).toMatch(new RegExp(`^${campo} \\(`));
  });

  it("mensagem cita o par e os dois valores", () => {
    expect(validateParamOrder({ ...ok, estoque_alerta_max: 5 })).toBe("estoque_alerta_max (5) deve ser menor ou igual a estoque_ideal (4)");
  });

  it("tudo zero é válido", () => {
    const zeros = Object.fromEntries(Object.keys(ok).map((k) => [k, 0])) as ParamUpdate;
    expect(validateParamOrder(zeros)).toBeNull();
  });

  it("todas as faixas iguais é válido (<=)", () => {
    expect(validateParamOrder({ ...ok, estoque_emergencia: 3, estoque_critico_min: 3, estoque_critico_max: 3, estoque_alerta_min: 3, estoque_alerta_max: 3, estoque_ideal: 3 })).toBeNull();
  });

  it("com várias inversões reporta a primeira na ordem das faixas", () => {
    expect(validateParamOrder({ ...ok, estoque_critico_max: 2.6, estoque_alerta_max: 9 })).toMatch(/^estoque_critico_max \(2\.6\)/);
  });

  it("CARACTERIZAÇÃO: NaN passa (comparações com NaN são false) — quem chama precisa barrar não-finitos", () => {
    // O body já é barrado pelo zod (z.number rejeita NaN), e o banco tem NOT NULL + CHECK de ordem.
    expect(validateParamOrder({ ...ok, estoque_critico_min: Number.NaN })).toBeNull();
  });
});
