/** Tipos do módulo hemovida (convocação de doadores). */

export type HemovidaSituacao = 'INTERVALO CUMPRIDO' | 'PROXIMO DO RETORNO' | 'AGUARDANDO INTERVALO';
export type TelefoneStatus = 'ok' | 'corrigido' | 'fixo' | 'invalido' | 'manual';

/** Contadores do topo da tela de doadores (sobre a base inteira da empresa, sem os filtros da lista). */
export interface HemovidaContagens {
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
}

/** Status do espelho de doadores (resposta de GET /doadores/sync e campo `sync` de GET /doadores). */
export interface HemovidaSyncStatus {
  /** Último sync com sucesso (ISO) ou null se nunca sincronizou. */
  atualizadoEm: string | null;
  defasagemSegundos: number | null;
  desatualizado: boolean;
  /** A convocação por WhatsApp está bloqueada (nunca sincronizou ou passou do teto de defasagem). */
  convocacaoBloqueada: boolean;
  emAndamento: boolean;
  ultimoStatus: "SUCESSO" | "FALHA" | "ABORTADO" | null;
  /** Só um código (ex.: ETIMEOUT, QUEDA_SUSPEITA), nunca a mensagem do driver. */
  ultimoErroCodigo: string | null;
  totalDoadores: number;
  /** Quando o próximo sync manual fica disponível (ISO) ou null se já está. */
  syncManualDisponivelEm: string | null;
}

/** Shape bruto de uma linha do recordset SQL Server. */
export interface HemovidaDoacaoRow {
  registro: string | number;
  doador: string;
  Proxima_Doacao: Date | null;
  documento: string | null;
  dtnasc: Date | null;
  celular: string | null;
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
