/**
 * Retrato do estoque para comunicação com pessoas (e-mail interno): os 8 tipos sanguíneos com a situação de cada um.
 * Regras puras. Nunca inventa valor: tipo que não veio na leitura, ou sem faixa cadastrada, fica SEM_DADOS.
 */
import { parseSituacao, type EstoqueSanguineoDto, type SituacaoEstoque } from "./estoque.ts";

export type NivelPainel = "EMERGENCIA" | "CRITICO" | "ALERTA" | "ADEQUADO" | "SEM_DADOS";

/** Ordem de leitura do painel: positivos na primeira linha, negativos na segunda. */
export const TIPOS_PAINEL = ["A+", "B+", "AB+", "O+", "A-", "B-", "AB-", "O-"] as const;
export type TipoPainel = (typeof TIPOS_PAINEL)[number];

export type PainelEstoque = {
  itens: Array<{ tipo: TipoPainel; nivel: NivelPainel }>;
  /** Momento da leitura do estoque (o `updated` da view é a validade das bolsas, não a data do dado). */
  lidoEm: Date;
};

const NIVEL: Record<SituacaoEstoque, NivelPainel> = {
  EMERGENCIA: "EMERGENCIA",
  CRITICO: "CRITICO",
  ALERTA: "ALERTA",
  IDEAL: "ADEQUADO",
  DESCONHECIDA: "SEM_DADOS",
};

export function montarPainel(itens: EstoqueSanguineoDto[], lidoEm: Date): PainelEstoque {
  const porTipo = new Map(itens.map((i) => [i.tipoSanguineo.toUpperCase(), i.situacao]));
  return { itens: TIPOS_PAINEL.map((tipo) => ({ tipo, nivel: NIVEL[parseSituacao(porTipo.get(tipo) ?? null)] })), lidoEm };
}
