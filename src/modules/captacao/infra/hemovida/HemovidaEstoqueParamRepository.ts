import { db } from "../../../../platform/db/prisma.ts";
import type { Client } from "../CaptacaoAgenda.ts";
import { ESTOQUE_PARAM_DEFAULTS, FATORES_RH, GRUPOS_ABO } from "../../domain/estoqueParams.ts";
import type { EstoqueParamDto, ParamUpdate } from "../../domain/estoqueParams.ts";

/**
 * Parâmetros das faixas de estoque (`hemovida_estoque_param`) da empresa. Acesso por db() escopado (a extensão de tenant filtra
 * pela empresa do contexto); o filtro explícito por empresa fica como defesa em profundidade, igual a hemovidaAjustes.ts.
 * Sem cache: os parâmetros mudam pela própria tela de edição.
 */

type EstoqueParamRow = {
  id: number;
  grupoabo: string;
  fatorrh: string;
  estoqueMin: number;
  estoqueEmergencia: unknown;
  estoqueCriticoMin: unknown;
  estoqueCriticoMax: unknown;
  estoqueAlertaMin: unknown;
  estoqueAlertaMax: unknown;
  estoqueIdeal: unknown;
};

/** `id_param` mantido no contrato HTTP por compatibilidade (era a PK de tb_interface_params); os Decimal viram number. */
function toDto(row: EstoqueParamRow): EstoqueParamDto {
  return {
    id_param: row.id,
    grupoabo: row.grupoabo,
    fatorrh: row.fatorrh,
    estoque_min: row.estoqueMin,
    estoque_emergencia: Number(row.estoqueEmergencia),
    estoque_critico_min: Number(row.estoqueCriticoMin),
    estoque_critico_max: Number(row.estoqueCriticoMax),
    estoque_alerta_min: Number(row.estoqueAlertaMin),
    estoque_alerta_max: Number(row.estoqueAlertaMax),
    estoque_ideal: Number(row.estoqueIdeal),
  };
}

/** Campos editáveis do DTO (snake_case, contrato HTTP) => colunas do model Prisma. */
function toData(p: ParamUpdate) {
  return {
    estoqueMin: p.estoque_min,
    estoqueEmergencia: p.estoque_emergencia,
    estoqueCriticoMin: p.estoque_critico_min,
    estoqueCriticoMax: p.estoque_critico_max,
    estoqueAlertaMin: p.estoque_alerta_min,
    estoqueAlertaMax: p.estoque_alerta_max,
    estoqueIdeal: p.estoque_ideal,
  };
}

const TIPOS = GRUPOS_ABO.flatMap((grupoabo) => FATORES_RH.map((fatorrh) => ({ grupoabo, fatorrh })));

/** Semeia as 8 linhas padrão da empresa que ainda não as tem. skipDuplicates (ON CONFLICT DO NOTHING): seguro em concorrência. */
async function ensureDefaults(empresaOperadoraId: number): Promise<void> {
  const existing = await db().hemovidaEstoqueParam.count({ where: { empresaOperadoraId } });
  if (existing >= TIPOS.length) return;
  const data = TIPOS.map((t) => ({ empresaOperadoraId, ...t, ...toData(ESTOQUE_PARAM_DEFAULTS) }));
  await db().hemovidaEstoqueParam.createMany({ data, skipDuplicates: true });
}

export async function queryParamsPg(empresaOperadoraId: number): Promise<EstoqueParamDto[]> {
  await ensureDefaults(empresaOperadoraId);
  const rows = await db().hemovidaEstoqueParam.findMany({
    where: { empresaOperadoraId },
    orderBy: [{ grupoabo: "asc" }, { fatorrh: "asc" }],
  });
  return rows.map(toDto);
}

/** null se o id não existe NA EMPRESA (id de outra empresa responde como inexistente). */
export async function getParamByIdPg(empresaOperadoraId: number, id: number): Promise<EstoqueParamDto | null> {
  const row = await db().hemovidaEstoqueParam.findFirst({ where: { id, empresaOperadoraId } });
  return row ? toDto(row) : null;
}

/** UPDATE de todos os campos editáveis (grupo/fator imutáveis). Devolve false se o id não existe na empresa. `client`: transação. */
export async function updateParamPg(empresaOperadoraId: number, id: number, body: ParamUpdate, client: Client = db()): Promise<boolean> {
  const result = await client.hemovidaEstoqueParam.updateMany({ where: { id, empresaOperadoraId }, data: toData(body) });
  return result.count > 0;
}

/** Grava as faixas de um tipo (cria a linha se a empresa ainda não a tem). Usado pelo import do legado (tb_interface_params). */
export async function upsertParamPg(empresaOperadoraId: number, grupoabo: string, fatorrh: string, body: ParamUpdate, client: Client = db()): Promise<void> {
  const data = toData(body);
  await client.hemovidaEstoqueParam.upsert({
    where: { empresaOperadoraId_grupoabo_fatorrh: { empresaOperadoraId, grupoabo, fatorrh } },
    create: { empresaOperadoraId, grupoabo, fatorrh, ...data },
    update: data,
  });
}
