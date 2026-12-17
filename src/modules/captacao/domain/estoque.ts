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

export type SituacaoEstoque = "EMERGENCIA" | "CRITICO" | "ALERTA" | "IDEAL" | "DESCONHECIDA";

/** Fator Rh da view (P/N, pos/neg, +/-) no formato da tela ("+" / "-"); desconhecido volta aparado. */
export function normalizarRh(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v === "p" || v === "+" || v.startsWith("pos")) return "+";
  if (v === "n" || v === "-" || v.startsWith("neg")) return "-";
  return raw.trim();
}

/** Trechos reconhecidos na situação textual da view (ordem importa: o primeiro que casar vence). */
const SITUACAO_TRECHOS: ReadonlyArray<readonly [string, SituacaoEstoque]> = [
  ["emergencia", "EMERGENCIA"], ["emerg", "EMERGENCIA"],
  ["critico", "CRITICO"], ["criti", "CRITICO"],
  ["alerta", "ALERTA"], ["alert", "ALERTA"], ["baixo", "ALERTA"],
  ["ideal", "IDEAL"], ["adequ", "IDEAL"], ["ok", "IDEAL"], ["norm", "IDEAL"],
];

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");

/** Situação textual da view (com ou sem acento, qualquer caixa) => situação canônica. */
export function parseSituacao(raw: string | null): SituacaoEstoque {
  if (!raw) return "DESCONHECIDA";
  const v = semAcento(raw).toLowerCase();
  for (const [trecho, situacao] of SITUACAO_TRECHOS) if (v.includes(trecho)) return situacao;
  return "DESCONHECIDA";
}

const SEVERIDADE: Record<SituacaoEstoque, number> = { EMERGENCIA: 1, CRITICO: 2, ALERTA: 3, IDEAL: 4, DESCONHECIDA: 9 };

/** Menor = mais grave. */
export function severidade(s: SituacaoEstoque): number {
  return SEVERIDADE[s] ?? SEVERIDADE.DESCONHECIDA;
}

/**
 * Agrega as linhas da view (uma por hemocomponente) por tipo sanguíneo: soma as quantidades e mantém a
 * situação (texto original) mais grave; mínimo/ideal vêm da primeira linha do tipo.
 */
export function agregarPorTipo(rows: EstoqueSanguineoRow[]): EstoqueSanguineoDto[] {
  const map = new Map<string, EstoqueSanguineoDto>();
  for (const r of rows) {
    const rh = normalizarRh(r.fatorrh);
    const grupo = r.grupoabo.trim();
    const key = `${grupo}${rh}`;
    const situacao = r.situacao ?? null;
    const existing = map.get(key);
    if (existing) {
      existing.quantidade += Number(r.estoque);
      if (severidade(parseSituacao(situacao)) < severidade(parseSituacao(existing.situacao))) existing.situacao = situacao;
    } else {
      map.set(key, {
        tipoSanguineo: key,
        grupoabo: grupo,
        fatorrh: rh,
        quantidade: Number(r.estoque),
        minimo: r.minimo != null ? Number(r.minimo) : null,
        ideal: r.ideal != null ? Number(r.ideal) : null,
        situacao,
      });
    }
  }
  return Array.from(map.values());
}
