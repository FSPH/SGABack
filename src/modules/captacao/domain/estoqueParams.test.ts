import { describe, it, expect } from "vitest";
import { editableOf, toDto, validateParamOrder } from "./estoqueParams.ts";
import type { EstoqueParamRow, ParamUpdate } from "./estoqueParams.ts";

const ok: ParamUpdate = {
  estoque_min: 10,
  estoque_emergencia: 0.5,
  estoque_critico_min: 1,
  estoque_critico_max: 2,
  estoque_alerta_min: 2,
  estoque_alerta_max: 3,
  estoque_ideal: 4,
};

describe("toDto", () => {
  it("converte os decimais que o mysql2 devolve como string em number", () => {
    const row = {
      id_param: 3, grupoabo: "A", fatorrh: "P", estoque_min: 12,
      estoque_emergencia: "0.50000000", estoque_critico_min: "1.00000000", estoque_critico_max: "2.25000000",
      estoque_alerta_min: "2.50000000", estoque_alerta_max: "3.00000000", estoque_ideal: "4.12345678",
    } as EstoqueParamRow;
    expect(toDto(row)).toEqual({
      id_param: 3, grupoabo: "A", fatorrh: "P", estoque_min: 12,
      estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2.25,
      estoque_alerta_min: 2.5, estoque_alerta_max: 3, estoque_ideal: 4.12345678,
    });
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
    // O body já é barrado pelo zod (z.number rejeita NaN), mas uma coluna NULL/lixo no MySQL vira 0/NaN em toDto e entra no merge.
    expect(validateParamOrder({ ...ok, estoque_critico_min: Number.NaN })).toBeNull();
  });
});

describe("toDto — bordas", () => {
  const base = {
    id_param: "8", grupoabo: "O", fatorrh: "N", estoque_min: "0",
    estoque_emergencia: "0.00000000", estoque_critico_min: 0, estoque_critico_max: "1",
    estoque_alerta_min: "1", estoque_alerta_max: "1", estoque_ideal: "1",
  };

  it("zeros em string viram 0 e id_param em string vira number", () => {
    const dto = toDto(base as unknown as EstoqueParamRow);
    expect(dto.id_param).toBe(8);
    expect(dto.estoque_min).toBe(0);
    expect(dto.estoque_emergencia).toBe(0);
  });

  it("null vira 0 e undefined/lixo vira NaN (Number nativo, sem fallback)", () => {
    const dto = toDto({ ...base, estoque_min: null, estoque_ideal: undefined, estoque_alerta_max: "abc" } as unknown as EstoqueParamRow);
    expect(dto.estoque_min).toBe(0);
    expect(dto.estoque_ideal).toBeNaN();
    expect(dto.estoque_alerta_max).toBeNaN();
  });

  it("não vaza colunas extras do SELECT * para o DTO", () => {
    const dto = toDto({ ...base, coluna_nova: "x" } as unknown as EstoqueParamRow);
    expect(dto).not.toHaveProperty("coluna_nova");
    expect(Object.keys(dto)).toHaveLength(10);
  });
});
