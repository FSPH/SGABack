import type { RowDataPacket } from "mysql2";

/** Nomes possíveis da coluna de hemocomponente na view (ordem de prioridade). */
const HEMOCOMP_COLS = ["hemocomponente", "componente", "produto", "descricao", "descricaocomponente", "tipo_componente"] as const;

export interface EstoqueSanguineoRow extends RowDataPacket {
  grupoabo: string;
  fatorrh: string;
  estoque: number;
  minimo: number | null;
  ideal: number | null;
  situacao: string | null;
  [key: string]: unknown;
}

export interface HemocomponenteDetalhe {
  nome: string;
  quantidade: number;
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
  hemocomponentes: HemocomponenteDetalhe[];
}

export interface EstoqueResumo {
  itens: EstoqueSanguineoDto[];
  total: number;
  atualizadoEm: string;
}

export type SituacaoEstoque = "EMERGENCIA" | "CRITICO" | "ALERTA" | "IDEAL" | "DESCONHECIDA";

export function normalizarRh(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v === "p" || v === "+" || v.startsWith("pos")) return "+";
  if (v === "n" || v === "-" || v.startsWith("neg")) return "-";
  return raw.trim();
}

const SITUACAO_TRECHOS: ReadonlyArray<readonly [string, SituacaoEstoque]> = [
  ["emergencia", "EMERGENCIA"], ["emerg", "EMERGENCIA"],
  ["critico", "CRITICO"], ["criti", "CRITICO"],
  ["alerta", "ALERTA"], ["alert", "ALERTA"], ["baixo", "ALERTA"],
  ["ideal", "IDEAL"], ["adequ", "IDEAL"], ["ok", "IDEAL"], ["norm", "IDEAL"],
];

const semAcento = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export function parseSituacao(raw: string | null): SituacaoEstoque {
  if (!raw) return "DESCONHECIDA";
  const v = semAcento(raw).toLowerCase();
  for (const [trecho, situacao] of SITUACAO_TRECHOS) if (v.includes(trecho)) return situacao;
  return "DESCONHECIDA";
}

const SEVERIDADE: Record<SituacaoEstoque, number> = { EMERGENCIA: 1, CRITICO: 2, ALERTA: 3, IDEAL: 4, DESCONHECIDA: 9 };

export function severidade(s: SituacaoEstoque): number {
  return SEVERIDADE[s] ?? SEVERIDADE.DESCONHECIDA;
}

function detectarNomeHemocomp(row: EstoqueSanguineoRow): string | null {
  for (const col of HEMOCOMP_COLS) {
    const v = row[col];
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return null;
}

/**
 * Agrega linhas da view (uma por hemocomponente) por tipo sanguíneo.
 * Mantém o breakdown de hemocomponentes em `hemocomponentes[]`.
 */
export function agregarPorTipo(rows: EstoqueSanguineoRow[]): EstoqueSanguineoDto[] {
  const map = new Map<string, EstoqueSanguineoDto>();

  for (const r of rows) {
    const rh = normalizarRh(r.fatorrh);
    const grupo = r.grupoabo.trim();
    const key = `${grupo}${rh}`;
    const situacao = r.situacao ?? null;
    const qty = Number(r.estoque);
    const nomeComp = detectarNomeHemocomp(r);

    const detalhe: HemocomponenteDetalhe = {
      nome: nomeComp ?? "Hemocomponente",
      quantidade: qty,
      minimo: r.minimo != null ? Number(r.minimo) : null,
      ideal: r.ideal != null ? Number(r.ideal) : null,
      situacao,
    };

    const existing = map.get(key);
    if (existing) {
      existing.quantidade += qty;
      if (severidade(parseSituacao(situacao)) < severidade(parseSituacao(existing.situacao)))
        existing.situacao = situacao;
      existing.hemocomponentes.push(detalhe);
    } else {
      map.set(key, {
        tipoSanguineo: key,
        grupoabo: grupo,
        fatorrh: rh,
        quantidade: qty,
        minimo: r.minimo != null ? Number(r.minimo) : null,
        ideal: r.ideal != null ? Number(r.ideal) : null,
        situacao,
        hemocomponentes: [detalhe],
      });
    }
  }

  return Array.from(map.values());
}
