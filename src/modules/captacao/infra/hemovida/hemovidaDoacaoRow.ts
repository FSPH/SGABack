/** Linha do recordset do SQL Server legado (doadores elegíveis) e o mapeamento para o doador de origem do domínio. */
import { cpfDoDocumento, mascararNomeMae } from "../../domain/aptidaoTempo.ts";
import { tipoSanguineo, type DoadorOrigem } from "../../domain/hemovidaDoador.ts";
import { cpfHasherFromEnv, type CpfHasher } from "./cpfHash.ts";

/** Shape bruto de uma linha do recordset. `documento` (numident) e `nomemae` (coluna `maedoa` do legado) só servem para derivar cpfHash/maeMascarada: nunca são gravados em claro. */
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
  documento?: string | null;
  nomemae?: string | null;
}

/** DATE do mssql chega como Date em UTC (meia-noite): a chave do dia é a parte de data do ISO. */
const chaveDia = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

/**
 * `cpfHash`: HMAC do CPF; "" = conferido e sem CPF válido no cadastro; null = NÃO conferido (sem CAPTACAO_PEPPER). A distinção evita tratar
 * como "sem CPF" um cadastro que só não foi processado. O nome da mãe sai sempre mascarado.
 */
export function paraDoadorOrigem(row: HemovidaDoacaoRow, hasher: CpfHasher | null = cpfHasherFromEnv()): DoadorOrigem {
  const cpf = cpfDoDocumento(row.documento);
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
    cpfHash: !hasher ? null : cpf ? hasher(cpf) : "",
    maeMascarada: mascararNomeMae(row.nomemae),
    atendidoEm: row.dtatend ? row.dtatend.getTime() : null,
  };
}
