/** Tipos do módulo hemovida (convocação de doadores). */

export type HemovidaSituacao = 'INTERVALO CUMPRIDO' | 'PROXIMO DO RETORNO' | 'AGUARDANDO INTERVALO';
export type TelefoneStatus = 'ok' | 'corrigido' | 'fixo' | 'invalido' | 'manual';

export interface HemovidaFiltros {
  situacao?: HemovidaSituacao | '';
  telStatus?: TelefoneStatus | '';
  tipo?: string;
  search?: string;
  hideContacted?: boolean;
}

export interface HemovidaPage {
  data: HemovidaDoadorDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: {
    CUMPRIDO: number;
    PROXIMO: number;
    AGUARDANDO: number;
    total: number;
    prontos: number;
    ajuste: number;
    invalidos: number;
    contatados: number;
    prontosNoCumprido: number;
    mediaDiasAguardando: number;
  };
}

/** Shape bruto de uma linha do recordset SQL Server. */
export interface HemovidaDoacaoRow {
  registro: string | number;
  doador: string;
  Proxima_Doacao: Date | null;
  documento: string | null;
  dtnasc: Date | null;
  celular: string | null;
  /** Nome da mãe (dbo.doador.nomemae). Só serve à confirmação MASCARADA do agendamento; nunca entra em DTO. */
  nomemae?: string | null;
  Ndoacao: number | null;
  doacao365: number | null;
  grupoabo: string | null;
  fatorrh: string | null;
  dtatend: Date | null;
  Ultima_Doacao: Date | null;
  Dias_Para_Retorno: number | null;
  Situacao_Retorno: string | null;
}

/** DTO público da API (sem dados de saúde brutos; apenas classificação e telefone normalizado). */
export interface HemovidaDoadorDto {
  registro: string;
  nome: string;
  documento: string;
  idade: number | null;
  tipoSanguineo: string;
  doacoes: number;
  doacoes365: number;
  ultimaDoacao: string | null;
  proximaDoacao: string | null;
  diasParaRetorno: number | null;
  situacao: HemovidaSituacao;
  telefoneOriginal: string;
  telefoneNumero: string;
  telefoneFormatado: string;
  telefoneStatus: TelefoneStatus;
  telefoneMotivo: string;
  whatsapp: string;
  contatado: boolean;
  contatadoEm: string | null;
}
