/**
 * Integração em memória do fluxo de parâmetros de estoque: repositório REAL (HemovidaEstoqueParamRepository), service REAL
 * (estoqueParamsAdmin) e cache REAL (estoqueQuery). Só o delegate Prisma `hemovidaEstoqueParam` é um fake com estado (filtra por
 * empresaOperadoraId, unique (empresa, grupo, fator), skipDuplicates) e o vwestoque é simulado.
 * Prova o filtro explícito por empresa (defesa em profundidade); o escopo da extensão de tenant é coberto em platform/tenant.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import { validateParamOrder } from "../domain/estoqueParams.ts";
import type { EstoqueParamDto } from "../domain/estoqueParams.ts";

type Row = {
  id: number; empresaOperadoraId: number; grupoabo: string; fatorrh: string; estoqueMin: number;
  estoqueEmergencia: number; estoqueCriticoMin: number; estoqueCriticoMax: number;
  estoqueAlertaMin: number; estoqueAlertaMax: number; estoqueIdeal: number;
};

/** Fake com estado do delegate Prisma. `readGate(n)`: as próximas n leituras por id só respondem quando as n chegaram (interleaving determinístico). */
function createParamStore() {
  const rows: Row[] = [];
  let nextId = 1;
  let gate: { n: number; waiting: (() => void)[] } | null = null;
  /** Semântica do Prisma: chave com valor undefined no where é ignorada (não filtra). */
  const matches = (r: Row, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => v === undefined || r[k as keyof Row] === v);
  const sameTipo = (a: Pick<Row, "empresaOperadoraId" | "grupoabo" | "fatorrh">, b: typeof a) =>
    a.empresaOperadoraId === b.empresaOperadoraId && a.grupoabo === b.grupoabo && a.fatorrh === b.fatorrh;
  const delegate = {
    count: vi.fn(async ({ where }: { where: { empresaOperadoraId: number } }) => rows.filter((r) => matches(r, where)).length),
    createMany: vi.fn(async ({ data, skipDuplicates }: { data: Omit<Row, "id">[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const d of data) {
        if (rows.some((r) => sameTipo(r, d))) {
          if (skipDuplicates) continue;
          throw new Error("Unique constraint failed");
        }
        rows.push({ id: nextId++, ...d });
        count++;
      }
      return { count };
    }),
    findMany: vi.fn(async ({ where }: { where: { empresaOperadoraId: number } }) =>
      rows
        .filter((r) => matches(r, where))
        .sort((a, b) => (a.grupoabo === b.grupoabo ? (a.fatorrh < b.fatorrh ? -1 : 1) : a.grupoabo < b.grupoabo ? -1 : 1))
        .map((r) => ({ ...r }))),
    findFirst: vi.fn(async ({ where }: { where: { id: number; empresaOperadoraId: number } }) => {
      const hit = rows.find((r) => matches(r, where));
      const snapshot = hit ? { ...hit } : null;
      if (gate) {
        const g = gate;
        await new Promise<void>((resolve) => {
          g.waiting.push(resolve);
          if (g.waiting.length >= g.n) {
            gate = null;
            g.waiting.forEach((r) => r());
          }
        });
      }
      return snapshot;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: { id: number; empresaOperadoraId: number }; data: Partial<Row> }) => {
      const hit = rows.find((r) => matches(r, where));
      if (!hit) return { count: 0 };
      Object.assign(hit, data);
      return { count: 1 };
    }),
  };
  return {
    rows,
    delegate,
    readGate(n: number) {
      gate = { n, waiting: [] };
    },
    /** Insere uma linha customizada (simula empresa parcialmente semeada). */
    seed(r: Omit<Row, "id">) {
      rows.push({ id: nextId++, ...r });
    },
  };
}

let store = createParamStore();
let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const queryVwestoque = vi.fn();
vi.mock("../infra/hemovida/hemovidaEstoqueQuery.ts", () => ({ queryVwestoque }));

const { listEstoqueParams, updateEstoqueParam } = await import("./estoqueParamsAdmin.ts");
const { queryEstoque, invalidateEstoqueCache } = await import("../infra/hemovida/estoqueQuery.ts");

const A = 10;
const B = 20;
const actor = { userId: 42, now: new Date("2026-12-18T12:00:00Z") };

const tipoDe = (p: EstoqueParamDto) => `${p.grupoabo}${p.fatorrh}`;
const byTipo = (list: EstoqueParamDto[], tipo: string) => list.find((p) => tipoDe(p) === tipo)!;
const auditEntries = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any[]) => c[0].data);

beforeEach(() => {
  store = createParamStore();
  prismaMock = createPrismaMock();
  prismaMock.hemovidaEstoqueParam = store.delegate;
  invalidateEstoqueCache();
  queryVwestoque.mockReset().mockResolvedValue([{ grupoabo: "A", fatorrh: "+", bolsas: 8, updated: null }]);
});

describe("isolamento entre empresas (CA7)", () => {
  it("PATCH da empresa A não altera o GET da empresa B (mesmo tipo A+)", async () => {
    const bAntes = await listEstoqueParams(B);
    const aAntes = await listEstoqueParams(A);
    const idA = byTipo(aAntes, "A+").id_param;

    await updateEstoqueParam(A, idA, { estoque_ideal: 50, estoque_alerta_max: 40 }, actor);

    const aDepois = await listEstoqueParams(A);
    const bDepois = await listEstoqueParams(B);
    expect(byTipo(aDepois, "A+")).toMatchObject({ estoque_ideal: 50, estoque_alerta_max: 40 });
    expect(bDepois).toEqual(bAntes);
    expect(byTipo(bDepois, "A+")).toMatchObject({ estoque_ideal: 11, estoque_alerta_max: 10 });
  });

  it("PATCH pela empresa B usando o id de uma linha da empresa A => 404, linha de A intacta e nada auditado", async () => {
    await listEstoqueParams(B);
    const aAntes = await listEstoqueParams(A);
    const idA = byTipo(aAntes, "O-").id_param;

    await expect(updateEstoqueParam(B, idA, { estoque_ideal: 99 }, actor)).rejects.toMatchObject({ status: 404 });

    expect(await listEstoqueParams(A)).toEqual(aAntes);
    expect(store.delegate.updateMany).not.toHaveBeenCalled();
    expect(auditEntries()).toEqual([]);
  });

  it("GET de cada empresa só devolve as 8 linhas dela", async () => {
    const a = await listEstoqueParams(A);
    const b = await listEstoqueParams(B);
    expect(a).toHaveLength(8);
    expect(b).toHaveLength(8);
    const idsA = new Set(a.map((p) => p.id_param));
    expect(b.some((p) => idsA.has(p.id_param))).toBe(false);
    expect(store.rows.filter((r) => r.empresaOperadoraId === A)).toHaveLength(8);
    expect(store.rows.filter((r) => r.empresaOperadoraId === B)).toHaveLength(8);
  });
});

describe("cache do estoque por empresa após PATCH", () => {
  it("PATCH de A invalida só o cache de A: A reflete a nova faixa na hora, B continua servido do cache", async () => {
    const estoqueA0 = await queryEstoque(A);
    const estoqueB0 = await queryEstoque(B);
    expect(queryVwestoque).toHaveBeenCalledTimes(2);
    expect(estoqueA0[0]).toMatchObject({ grupoabo: "A", estoque: 8, situacao: "ALERTA", ideal: 11 });

    const idA = byTipo(await listEstoqueParams(A), "A+").id_param;
    // 8 bolsas passam a ser CRITICO em A (crítico 1..9).
    await updateEstoqueParam(A, idA, { estoque_critico_max: 9, estoque_alerta_min: 9.5, estoque_alerta_max: 12, estoque_ideal: 20 }, actor);

    const estoqueA1 = await queryEstoque(A);
    expect(queryVwestoque).toHaveBeenCalledTimes(3);
    expect(estoqueA1[0]).toMatchObject({ situacao: "CRITICO", ideal: 20, critico_max: 9 });

    const estoqueB1 = await queryEstoque(B);
    expect(queryVwestoque).toHaveBeenCalledTimes(3); // B não foi reconsultado
    expect(estoqueB1).toBe(estoqueB0);
    expect(estoqueB1[0]).toMatchObject({ situacao: "ALERTA", ideal: 11 });
  });

  it("PATCH rejeitado (ordem inválida) não invalida o cache da empresa", async () => {
    await queryEstoque(A);
    const idA = byTipo(await listEstoqueParams(A), "A+").id_param;
    await expect(updateEstoqueParam(A, idA, { estoque_emergencia: 3 }, actor)).rejects.toMatchObject({ status: 400, code: "INVALID_ORDER" });
    await queryEstoque(A);
    expect(queryVwestoque).toHaveBeenCalledTimes(1);
  });
});

describe("ensureDefaults (semeadura no 1º acesso)", () => {
  const custom = (grupoabo: string, fatorrh: string) => ({
    empresaOperadoraId: A, grupoabo, fatorrh, estoqueMin: 30,
    estoqueEmergencia: 2, estoqueCriticoMin: 3, estoqueCriticoMax: 4, estoqueAlertaMin: 5, estoqueAlertaMax: 6, estoqueIdeal: 70,
  });

  it("0 linhas: semeia os 8 tipos com os defaults", async () => {
    const list = await listEstoqueParams(A);
    expect(list.map(tipoDe).sort()).toEqual(["A+", "A-", "AB+", "AB-", "B+", "B-", "O+", "O-"]);
    expect(list.every((p) => p.estoque_ideal === 11 && p.estoque_min === 1 && p.estoque_emergencia === 0)).toBe(true);
    expect(store.delegate.createMany).toHaveBeenCalledTimes(1);
  });

  it("3 linhas já customizadas: completa as 5 que faltam SEM sobrescrever as existentes", async () => {
    store.seed(custom("A", "+"));
    store.seed(custom("B", "-"));
    store.seed(custom("O", "-"));
    const list = await listEstoqueParams(A);
    expect(list).toHaveLength(8);
    for (const t of ["A+", "B-", "O-"]) expect(byTipo(list, t)).toMatchObject({ estoque_min: 30, estoque_ideal: 70 });
    for (const t of ["A-", "B+", "AB+", "AB-", "O+"]) expect(byTipo(list, t)).toMatchObject({ estoque_min: 1, estoque_ideal: 11 });
  });

  it("8 linhas: não tenta semear (nenhum createMany) e preserva os valores", async () => {
    for (const g of ["A", "B", "AB", "O"]) for (const f of ["+", "-"]) store.seed(custom(g, f));
    const list = await listEstoqueParams(A);
    expect(store.delegate.createMany).not.toHaveBeenCalled();
    expect(list).toHaveLength(8);
    expect(list.every((p) => p.estoque_ideal === 70)).toBe(true);
  });

  it("semear A não cria linhas em B; 1º acesso concorrente da mesma empresa não duplica (skipDuplicates)", async () => {
    await Promise.all([listEstoqueParams(A), listEstoqueParams(A)]);
    expect(store.rows.filter((r) => r.empresaOperadoraId === A)).toHaveLength(8);
    expect(store.rows.filter((r) => r.empresaOperadoraId === B)).toHaveLength(0);
  });
});

describe("PATCH concorrente no mesmo tipo (merge)", () => {
  // Defaults: alerta 6..10. p1 sobe o alerta mín para 9 (válido: 9 <= 10); p2 desce o alerta máx para 7 (válido: 6 <= 7).
  // Juntos ficariam 9 > 7 (fora de ordem).

  it("em sequência: o 2º PATCH mescla com o estado já gravado e é recusado com INVALID_ORDER", async () => {
    const id = byTipo(await listEstoqueParams(A), "A+").id_param;
    await updateEstoqueParam(A, id, { estoque_alerta_min: 9 }, actor);
    await expect(updateEstoqueParam(A, id, { estoque_alerta_max: 7 }, actor)).rejects.toMatchObject({ status: 400, code: "INVALID_ORDER" });
    expect(byTipo(await listEstoqueParams(A), "A+")).toMatchObject({ estoque_alerta_min: 9, estoque_alerta_max: 10 });
  });

  it("simultâneos (ambos leem antes de gravar): o resultado final SEMPRE respeita a ordem; last-writer-wins perde o campo do outro", async () => {
    const id = byTipo(await listEstoqueParams(A), "A+").id_param;
    store.readGate(2);
    const results = await Promise.allSettled([
      updateEstoqueParam(A, id, { estoque_alerta_min: 9 }, actor),
      updateEstoqueParam(A, id, { estoque_alerta_max: 7 }, actor),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);

    const final = byTipo(await listEstoqueParams(A), "A+");
    const { id_param: _i, grupoabo: _g, fatorrh: _f, ...valores } = final;
    expect(validateParamOrder(valores)).toBeNull();
    // Como o UPDATE grava a linha mesclada inteira, só um dos dois patches sobrevive (nunca os dois juntos).
    const sobreviveuP1 = final.estoque_alerta_min === 9 && final.estoque_alerta_max === 10;
    const sobreviveuP2 = final.estoque_alerta_min === 6 && final.estoque_alerta_max === 7;
    expect(sobreviveuP1 !== sobreviveuP2).toBe(true);
    // Ambos foram auditados, cada um só com o próprio campo.
    expect(auditEntries().map((e: any) => e.details.fields)).toEqual([["estoque_alerta_min"], ["estoque_alerta_max"]]);
  });

  it("PATCH sem mudança real grava e audita com fields vazio", async () => {
    const id = byTipo(await listEstoqueParams(A), "A+").id_param;
    const r = await updateEstoqueParam(A, id, { estoque_ideal: 11 }, actor);
    expect(r.estoque_ideal).toBe(11);
    expect(auditEntries()).toEqual([expect.objectContaining({ action: "UPDATE_STOCK_PARAMS", details: { paramId: id, tipo: "A+", fields: [] } })]);
  });
});
