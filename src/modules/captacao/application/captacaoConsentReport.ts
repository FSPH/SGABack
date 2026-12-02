/**
 * Relatório SOMENTE LEITURA dos textos de consentimento POR AGENDA (legado, anterior ao consentimento global): lista os
 * textos distintos (por sha256) de aviso de privacidade, consentimento de saúde e autorização do responsável guardados
 * como prova em `captacao_consent_versions` (tabela imutável), com a contagem de agendas (total e ACTIVE) e de
 * agendamentos que ACEITARAM aquele texto (prova legada: consent_source AGENDA e sha256 do aceite igual ao do texto —
 * nunca o total da agenda, para não atribuir um aceite a texto que o titular não viu). Nada é gravado.
 * Execução: `npm run captacao:consent-report` (`-- --full` = texto inteiro).
 */
import type { PrismaClient } from "@prisma/client";

export type ConsentReportKind = "PRIVACY" | "HEALTH" | "GUARDIAN";

/** Uma versão de texto guardada para uma agenda (prova legada). */
export type ReportVersion = {
  agendaId: number;
  slug: string;
  status: string;
  kind: string;
  text: string;
  sha256: string;
};

export type ReportEntry = {
  kind: ConsentReportKind;
  sha256: string;
  length: number;
  text: string;
  agendas: number;
  activeAgendas: number;
  agendamentos: number;
  slugs: string[];
};

const KINDS: readonly ConsentReportKind[] = ["PRIVACY", "HEALTH", "GUARDIAN"];

/** Chave de contagem de aceites: tipo + sha256 do texto aceito. */
export const proofKey = (kind: string, sha256: string) => `${kind}:${sha256}`;

/**
 * Agrupa por (tipo, sha256 gravado na prova). Cada agenda conta uma vez por grupo, mesmo com várias versões de texto
 * igual. `acceptsByProof`: aceites legados por proofKey(tipo, sha256), contados uma vez por grupo.
 */
export function buildConsentReport(versions: ReportVersion[], acceptsByProof: Map<string, number>): ReportEntry[] {
  const groups = new Map<string, ReportEntry & { agendaIds: Set<number> }>();
  for (const v of versions) {
    const kind = v.kind as ConsentReportKind;
    if (!KINDS.includes(kind) || v.text.trim().length === 0) continue;
    const key = `${kind}:${v.sha256}`;
    const entry =
      groups.get(key) ?? {
        kind,
        sha256: v.sha256,
        length: v.text.length,
        text: v.text,
        agendas: 0,
        activeAgendas: 0,
        agendamentos: acceptsByProof.get(proofKey(kind, v.sha256)) ?? 0,
        slugs: [],
        agendaIds: new Set<number>(),
      };
    if (!entry.agendaIds.has(v.agendaId)) {
      entry.agendaIds.add(v.agendaId);
      entry.agendas += 1;
      if (v.status === "ACTIVE") entry.activeAgendas += 1;
      entry.slugs.push(v.slug);
    }
    groups.set(key, entry);
  }
  return [...groups.values()]
    .map(({ agendaIds: _ids, ...entry }) => entry)
    .sort((a, b) => a.kind.localeCompare(b.kind) || b.activeAgendas - a.activeAgendas || b.agendas - a.agendas);
}

/** Lê a prova legada e os aceites legados por sha256 (somente SELECT) e monta o relatório. */
export async function loadConsentReport(
  client: Pick<PrismaClient, "captacaoConsentVersion" | "captacaoAgendamento">,
): Promise<ReportEntry[]> {
  const rows = await client.captacaoConsentVersion.findMany({
    select: { agendaId: true, kind: true, noticeText: true, noticeSha256: true, agenda: { select: { slug: true, status: true } } },
    orderBy: [{ agendaId: "asc" }, { id: "asc" }],
  });
  const accepts = new Map<string, number>();
  const legacy = { consentSource: "AGENDA" };
  const fields = [
    ["PRIVACY", "consentNoticeSha256"],
    ["HEALTH", "healthConsentSha256"],
    ["GUARDIAN", "guardianConsentSha256"],
  ] as const;
  for (const [kind, field] of fields) {
    // campo dinâmico: os tipos genéricos do groupBy do Prisma não resolvem (TS2615); a forma do resultado é fixa
    const groupBy = client.captacaoAgendamento.groupBy as unknown as (args: object) => Promise<Record<string, any>[]>;
    const grouped = await groupBy({ by: [field], where: { ...legacy, [field]: { not: null } }, _count: { _all: true } });
    for (const g of grouped) accepts.set(proofKey(kind, g[field]), g._count._all);
  }
  const versions = rows.map((r) => ({
    agendaId: r.agendaId,
    slug: r.agenda.slug,
    status: r.agenda.status,
    kind: r.kind,
    text: r.noticeText,
    sha256: r.noticeSha256,
  }));
  return buildConsentReport(versions, accepts);
}

/** Texto para o terminal; `full` imprime o texto inteiro, senão só o começo. */
export function formatConsentReport(entries: ReportEntry[], full = false): string {
  if (entries.length === 0) return "Nenhum texto de consentimento por agenda encontrado.\n";
  return (
    entries
      .map((e) => {
        const shown = full || e.text.length <= 160 ? e.text : `${e.text.slice(0, 160)}...`;
        return [
          `[${e.kind}] sha256=${e.sha256} (${e.length} caracteres)`,
          `  agendas: ${e.agendas} (ACTIVE: ${e.activeAgendas}) | aceites deste texto: ${e.agendamentos} | ${e.slugs.join(", ")}`,
          `  ${shown.replace(/\n/g, "\n  ")}`,
        ].join("\n");
      })
      .join("\n\n") + "\n"
  );
}
