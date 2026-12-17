import type { ResultSetHeader } from "mysql2";
import { getMysqlPool } from "./mysqlPool.ts";
import { PARAM_FIELDS, toDto } from "../../domain/estoqueParams.ts";
import type { EstoqueParamDto, EstoqueParamRow, ParamUpdate } from "../../domain/estoqueParams.ts";

// Sem cache: os parâmetros mudam pela própria tela de edição.
const SELECT_SQL = `SELECT * FROM tb_interface_params`;
const UPDATE_SQL = `UPDATE tb_interface_params SET ${PARAM_FIELDS.map((f) => `${f} = ?`).join(", ")} WHERE id_param = ?`;

export async function queryParams(): Promise<EstoqueParamDto[]> {
  const [rows] = await getMysqlPool().query<EstoqueParamRow[]>(`${SELECT_SQL} ORDER BY grupoabo, fatorrh`);
  return rows.map(toDto);
}

export async function getParamById(id: number): Promise<EstoqueParamDto | null> {
  const [rows] = await getMysqlPool().query<EstoqueParamRow[]>(`${SELECT_SQL} WHERE id_param = ?`, [id]);
  return rows[0] ? toDto(rows[0]) : null;
}

/** UPDATE de todos os campos editáveis (nunca INSERT/DELETE). Devolve false se o id não existe. */
export async function updateParam(id: number, body: ParamUpdate): Promise<boolean> {
  const values = [...PARAM_FIELDS.map((f) => body[f]), id];
  const [result] = await getMysqlPool().execute<ResultSetHeader>(UPDATE_SQL, values);
  return result.affectedRows > 0;
}
