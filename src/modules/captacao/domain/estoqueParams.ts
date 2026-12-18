/**
 * Parâmetros de estoque por tipo sanguíneo (`hemovida_estoque_param`, PostgreSQL do SGA, um conjunto por empresa).
 * 8 linhas por empresa (A/B/AB/O x +/-): semeadas com ESTOQUE_PARAM_DEFAULTS no primeiro acesso; depois só leitura e UPDATE.
 */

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

/** Grupos ABO e fatores Rh canônicos ('+'/'-'): as 8 linhas de cada empresa. */
export const GRUPOS_ABO = ["A", "B", "AB", "O"] as const;
export const FATORES_RH = ["+", "-"] as const;

/** Faixas genéricas das linhas semeadas (mesmos valores dos DEFAULT da migration 20261222000001_hemovida_estoque_param). */
export const ESTOQUE_PARAM_DEFAULTS: Readonly<ParamUpdate> = {
  estoque_min: 1,
  estoque_emergencia: 0,
  estoque_critico_min: 1,
  estoque_critico_max: 5,
  estoque_alerta_min: 6,
  estoque_alerta_max: 10,
  estoque_ideal: 11,
};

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
