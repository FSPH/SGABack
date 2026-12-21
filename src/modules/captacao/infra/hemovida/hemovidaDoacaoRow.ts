/** Linha do recordset do SQL Server legado (doadores elegíveis) e o mapeamento para o doador de origem do domínio. */
import { tipoSanguineo, type DoadorOrigem } from "../../domain/hemovidaDoador.ts";

/** Shape bruto de uma linha do recordset (sem documento: o numident não é lido do legado). */
export interface HemovidaDoacaoRow {
  registro: string | number;
  doador: string | null;
  Proxima_Doacao: Date | null;
  dtnasc: Date | null;
  celular: string | null;
  Ndoacao: number | null;
  doacao365: number | null;
  grupoabo: string | null;
  fatorrh: string | null;
  dtatend: Date | null;
  Ultima_Doacao: Date | null;
}

/** DATE do mssql chega como Date em UTC (meia-noite): a chave do dia é a parte de data do ISO. */
const chaveDia = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

export function paraDoadorOrigem(row: HemovidaDoacaoRow): DoadorOrigem {
  return {
    registro: String(row.registro),
    nome: row.doador ?? "",
    dtNasc: chaveDia(row.dtnasc),
    celular: row.celular ?? "",
    tipoSanguineo: tipoSanguineo(row.grupoabo, row.fatorrh),
    doacoes: row.Ndoacao ?? 0,
    doacoes365: row.doacao365 ?? 0,
    ultimaDoacao: chaveDia(row.Ultima_Doacao),
    proximaDoacao: chaveDia(row.Proxima_Doacao),
    atendidoEm: row.dtatend ? row.dtatend.getTime() : null,
  };
}
