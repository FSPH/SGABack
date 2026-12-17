import type { RowDataPacket } from "mysql2";

/**
 * Parâmetros de estoque por tipo sanguíneo (`tb_interface_params`, MySQL fsph_cms).
 * 8 linhas fixas (A/AB/B/O x P/N): só leitura e UPDATE, nunca INSERT/DELETE.
 * Os decimais chegam do mysql2 como string; `toDto` faz a coerção.
 */
export interface EstoqueParamRow extends RowDataPacket {
  id_param: number;
  grupoabo: string;
  fatorrh: string;
  estoque_min: number | string;
  estoque_emergencia: number | string;
  estoque_critico_min: number | string;
  estoque_critico_max: number | string;
  estoque_alerta_min: number | string;
  estoque_alerta_max: number | string;
  estoque_ideal: number | string;
}

/** Campos editáveis (todos numéricos). Nomes iguais às colunas, também no contrato HTTP. */
export const PARAM_FIELDS = [
  "estoque_min",
  "estoque_emergencia",
  "estoque_critico_min",
  "estoque_critico_max",
  "estoque_alerta_min",
  "estoque_alerta_max",
  "estoque_ideal",
] as const;

export type ParamField = (typeof PARAM_FIELDS)[number];

export type ParamUpdate = Record<ParamField, number>;

export interface EstoqueParamDto extends ParamUpdate {
  id_param: number;
  grupoabo: string;
  fatorrh: string;
}

export function toDto(row: EstoqueParamRow): EstoqueParamDto {
  return {
    id_param: Number(row.id_param),
    grupoabo: row.grupoabo,
    fatorrh: row.fatorrh,
    estoque_min: Number(row.estoque_min),
    estoque_emergencia: Number(row.estoque_emergencia),
    estoque_critico_min: Number(row.estoque_critico_min),
    estoque_critico_max: Number(row.estoque_critico_max),
    estoque_alerta_min: Number(row.estoque_alerta_min),
    estoque_alerta_max: Number(row.estoque_alerta_max),
    estoque_ideal: Number(row.estoque_ideal),
  };
}

/** Extrai só os campos editáveis de um DTO (base para mesclar um PATCH parcial). */
export function editableOf(dto: EstoqueParamDto): ParamUpdate {
  return Object.fromEntries(PARAM_FIELDS.map((f) => [f, dto[f]])) as ParamUpdate;
}

/** Ordem obrigatória das faixas: emergência <= crítico mín <= crítico máx <= alerta mín <= alerta máx <= ideal. */
const ORDER: ReadonlyArray<ParamField> = [
  "estoque_emergencia",
  "estoque_critico_min",
  "estoque_critico_max",
  "estoque_alerta_min",
  "estoque_alerta_max",
  "estoque_ideal",
];

/** Valida a ordem das faixas. Devolve a mensagem do primeiro par fora de ordem, ou null se OK. */
export function validateParamOrder(p: ParamUpdate): string | null {
  for (let i = 1; i < ORDER.length; i++) {
    const prev = ORDER[i - 1];
    const cur = ORDER[i];
    if (p[prev] > p[cur]) return `${prev} (${p[prev]}) deve ser menor ou igual a ${cur} (${p[cur]})`;
  }
  return null;
}
