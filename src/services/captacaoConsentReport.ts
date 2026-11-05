/**
 * Relatório SOMENTE LEITURA para o jurídico escolher o texto global: lista os textos distintos (por sha256) de
 * aviso de privacidade, consentimento de saúde e autorização do responsável usados hoje pelas agendas, com a
 * contagem de agendas (total e ACTIVE) e de agendamentos que aceitaram cada um. Nada é gravado.
 * Execução: `npm run captacao:consent-report` (use `-- --full` para imprimir o texto inteiro).
 */
import { createHash } from "crypto";
import type { PrismaClient } from "@prisma/client";

export type ConsentReportKind = "PRIVACY" | "HEALTH" | "GUARDIAN";

export type ReportAgenda = {
  id: number;
  slug: string;
  status: string;
  privacyNotice: string | null;
  healthConsentText: string | null;
  guardianConsentText: string | null;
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

const FIELDS: ReadonlyArray<[ConsentReportKind, keyof ReportAgenda]> = [
  ["PRIVACY", "privacyNotice"],
  ["HEALTH", "healthConsentText"],
  ["GUARDIAN", "guardianConsentText"],
];

/** Agrupa por (tipo, sha256 do texto exato). `appointmentsByAgenda`: total de agendamentos por agenda. */
export function buildConsentReport(agendas: ReportAgenda[], appointmentsByAgenda: Map<number, number>): ReportEntry[] {
  const groups = new Map<string, ReportEntry>();
  for (const agenda of agendas) {
    for (const [kind, field] of FIELDS) {
      const text = agenda[field] as string | null;
      if (text == null || text.trim().length === 0) continue;
      const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
      const key = `${kind}:${sha256}`;
      const entry = groups.get(key) ?? { kind, sha256, length: text.length, text, agendas: 0, activeAgendas: 0, agendamentos: 0, slugs: [] };
      entry.agendas += 1;
      if (agenda.status === "ACTIVE") entry.activeAgendas += 1;
      entry.agendamentos += appointmentsByAgenda.get(agenda.id) ?? 0;
      entry.slugs.push(agenda.slug);
      groups.set(key, entry);
    }
  }
  return [...groups.values()].sort((a, b) => a.kind.localeCompare(b.kind) || b.activeAgendas - a.activeAgendas || b.agendas - a.agendas);
}

/** Lê agendas e contagens (somente SELECT) e monta o relatório. */
export async function loadConsentReport(client: Pick<PrismaClient, "captacaoAgenda" | "captacaoAgendamento">): Promise<ReportEntry[]> {
  const agendas = await client.captacaoAgenda.findMany({
    select: { id: true, slug: true, status: true, privacyNotice: true, healthConsentText: true, guardianConsentText: true },
    orderBy: { id: "asc" },
  });
  const grouped = await client.captacaoAgendamento.groupBy({ by: ["agendaId"], _count: { _all: true } });
  return buildConsentReport(agendas, new Map(grouped.map((g) => [g.agendaId, g._count._all])));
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
          `  agendas: ${e.agendas} (ACTIVE: ${e.activeAgendas}) | agendamentos: ${e.agendamentos} | ${e.slugs.join(", ")}`,
          `  ${shown.replace(/\n/g, "\n  ")}`,
        ].join("\n");
      })
      .join("\n\n") + "\n"
  );
}
