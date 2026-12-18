/**
 * Import único das faixas de estoque do legado (tb_interface_params, MySQL fsph_cms) para hemovida_estoque_param da empresa
 * gestora. `planEstoqueParamsImport` é puro (normaliza, arredonda e valida cada linha); `importEstoqueParams` grava (upsert)
 * as linhas válidas no tenant do contexto. Linhas que o CHECK do banco recusaria (tipo desconhecido, negativo, fora de ordem,
 * duplicada) são rejeitadas e reportadas, nunca gravadas pela metade. Ver scripts/import-estoque-params-mysql.ts.
 */
import { db } from "../../../platform/db/prisma.ts";
import type { Client } from "../infra/CaptacaoAgenda.ts";
import { normalizarRh } from "../domain/estoque.ts";
import { FATORES_RH, GRUPOS_ABO, PARAM_FIELDS, validateParamOrder } from "../domain/estoqueParams.ts";
import type { ParamField, ParamUpdate } from "../domain/estoqueParams.ts";
import { upsertParamPg } from "../infra/hemovida/HemovidaEstoqueParamRepository.ts";

/** Linha crua do MySQL (mysql2 devolve DECIMAL como string). */
export type LegacyEstoqueParamRow = { grupoabo: unknown; fatorrh: unknown } & Record<ParamField, unknown>;

type ImportItem = { grupoabo: string; fatorrh: string; values: ParamUpdate };
type ImportPlan = {
  items: ImportItem[];
  /** "A+ estoque_ideal: 4.12345678 -> 4.12" (decimal(12,8) do legado => decimal(10,2); estoque_min => inteiro). */
  arredondados: string[];
  rejeitados: { linha: string; motivo: string }[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function planEstoqueParamsImport(rows: readonly LegacyEstoqueParamRow[]): ImportPlan {
  const plan: ImportPlan = { items: [], arredondados: [], rejeitados: [] };
  const vistos = new Set<string>();
  for (const row of rows) {
    const grupoabo = String(row.grupoabo ?? "").trim().toUpperCase();
    const fatorrh = normalizarRh(String(row.fatorrh ?? ""));
    const tipo = `${grupoabo}${fatorrh}`;
    const rejeitar = (motivo: string) => plan.rejeitados.push({ linha: tipo || "(vazio)", motivo });

    if (!(GRUPOS_ABO as readonly string[]).includes(grupoabo) || !(FATORES_RH as readonly string[]).includes(fatorrh)) {
      rejeitar(`tipo desconhecido (grupoabo="${String(row.grupoabo)}", fatorrh="${String(row.fatorrh)}")`);
      continue;
    }
    if (vistos.has(tipo)) {
      rejeitar("tipo duplicado no legado (mantida a primeira linha)");
      continue;
    }

    const values = {} as ParamUpdate;
    let invalido: string | null = null;
    for (const f of PARAM_FIELDS) {
      const raw = Number(row[f]);
      const max = f === "estoque_min" ? 32767 : 99999999.99;
      if (row[f] === null || row[f] === undefined || (typeof row[f] === "string" && (row[f] as string).trim() === "") || !Number.isFinite(raw) || raw < 0 || raw > max) {
        invalido = `${f} inválido (${String(row[f])})`;
        break;
      }
      const v = f === "estoque_min" ? Math.round(raw) : round2(raw);
      if (v !== raw) plan.arredondados.push(`${tipo} ${f}: ${raw} -> ${v}`);
      values[f] = v;
    }
    if (invalido) {
      rejeitar(invalido);
      continue;
    }
    const ordem = validateParamOrder(values);
    if (ordem) {
      rejeitar(ordem);
      continue;
    }
    vistos.add(tipo);
    plan.items.push({ grupoabo, fatorrh, values });
  }
  return plan;
}

/** Grava (upsert) todos os itens válidos na empresa, em transação única (tudo ou nada). Chamar dentro de runWithTenant(empresaId). */
export async function importEstoqueParams(empresaId: number, plan: ImportPlan): Promise<number> {
  if (plan.items.length === 0) return 0;
  await db().$transaction(async (tx) => {
    for (const item of plan.items) await upsertParamPg(empresaId, item.grupoabo, item.fatorrh, item.values, tx as Client);
  });
  return plan.items.length;
}
