import type { RowDataPacket } from "mysql2";

export interface EstoqueSanguineoRow extends RowDataPacket {
  grupoabo: string;
  fatorrh: string;
  estoque: number;
  minimo: number | null;
  ideal: number | null;
  situacao: string | null;
}

export interface EstoqueSanguineoDto {
  tipoSanguineo: string;
  grupoabo: string;
  fatorrh: string;
  quantidade: number;
  minimo: number | null;
  ideal: number | null;
  situacao: string | null;
}

export interface EstoqueResumo {
  itens: EstoqueSanguineoDto[];
  total: number;
  atualizadoEm: string;
}
