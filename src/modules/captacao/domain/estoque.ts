import type { RowDataPacket } from "mysql2";

export interface EstoqueSanguineoRow extends RowDataPacket {
  hemocomp: number;
  grupoabo: string;
  fatorrh: string;
}

export interface EstoqueSanguineoDto {
  tipoSanguineo: string;
  grupoabo: string;
  fatorrh: string;
  quantidade: number;
}

export interface EstoqueResumo {
  itens: EstoqueSanguineoDto[];
  total: number;
  atualizadoEm: string;
}
