import type { EstoqueParamDto } from "./estoqueParams.ts";

export interface EstoqueSanguineoRow {
  grupoabo: string;
  fatorrh: string;
  estoque: number;
  minimo: number | null;
  ideal: number | null;
  situacao: string | null;
  updated: Date | string | null;
  alerta_max: number | null;
  alerta_min: number | null;
  critico_max: number | null;
  critoco_min: number | null; // typo na view do banco
  emergencia: number | null;
  cobertura: number | null;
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
  // campos adicionais da view
  cobertura: number | null;
  alertaMax: number | null;
  alertaMin: number | null;
  criticoMax: number | null;
  criticoMin: number | null;
  limiarEmergencia: number | null;
  updatedAt: string | null;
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

export function computeSituacao(qty: number, params: EstoqueParamDto): SituacaoEstoque {
  if (qty <= params.estoque_emergencia) return "EMERGENCIA";
  if (qty <= params.estoque_critico_max) return "CRITICO";
  if (qty <= params.estoque_alerta_max) return "ALERTA";
  return "IDEAL";
}

export function parseSituacao(raw: string | null): SituacaoEstoque {
  if (!raw) return "DESCONHECIDA";
  const v = semAcento(raw).toLowerCase();
  // Negação ("não crítico", "sem emergência"): não é a situação nomeada; fica em ALERTA (fora do gatilho, mas sem afirmar que normalizou).
  if (/\b(nao|sem)\s+(esta\s+|em\s+)?(critic|emerg)/.test(v)) return "ALERTA";
  for (const [trecho, situacao] of SITUACAO_TRECHOS) if (v.includes(trecho)) return situacao;
  return "DESCONHECIDA";
}

const SEVERIDADE: Record<SituacaoEstoque, number> = { EMERGENCIA: 1, CRITICO: 2, ALERTA: 3, IDEAL: 4, DESCONHECIDA: 9 };

export function severidade(s: SituacaoEstoque): number {
  return SEVERIDADE[s] ?? SEVERIDADE.DESCONHECIDA;
}

function toNum(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

function toIso(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

export function agregarPorTipo(rows: EstoqueSanguineoRow[]): EstoqueSanguineoDto[] {
  const map = new Map<string, EstoqueSanguineoDto>();

  for (const r of rows) {
    const rh = normalizarRh(r.fatorrh);
    const grupo = r.grupoabo.trim();
    const key = `${grupo}${rh}`;
    const situacao = r.situacao ?? null;
    const qty = Number(r.estoque);

    const existing = map.get(key);
    if (existing) {
      existing.quantidade += qty;
      if (severidade(parseSituacao(situacao)) < severidade(parseSituacao(existing.situacao)))
        existing.situacao = situacao;
      // cobertura: acumular (soma dias de cada hemocomponente não faz sentido; manter o menor — pior caso)
      if (toNum(r.cobertura) != null && (existing.cobertura == null || toNum(r.cobertura)! < existing.cobertura!))
        existing.cobertura = toNum(r.cobertura);
    } else {
      map.set(key, {
        tipoSanguineo: key,
        grupoabo: grupo,
        fatorrh: rh,
        quantidade: qty,
        minimo: toNum(r.minimo),
        ideal: toNum(r.ideal),
        situacao,
        hemocomponentes: [],
        cobertura: toNum(r.cobertura),
        alertaMax: toNum(r.alerta_max),
        alertaMin: toNum(r.alerta_min),
        criticoMax: toNum(r.critico_max),
        criticoMin: toNum(r.critoco_min),
        limiarEmergencia: toNum(r.emergencia),
        updatedAt: toIso(r.updated),
      });
    }
  }

  return Array.from(map.values());
}
