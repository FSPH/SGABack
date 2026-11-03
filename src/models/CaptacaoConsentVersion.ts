import type { Client } from "./CaptacaoAgenda.ts";

/** Texto de consentimento versionado: aviso de privacidade, dados de saúde, autorização do responsável. */
export type ConsentKind = "PRIVACY" | "HEALTH" | "GUARDIAN";

/** Repositório das versões imutáveis dos textos de consentimento (só INSERT e leitura; UPDATE barrado no banco). */
export class CaptacaoConsentVersionModel {
  static find(tx: Client, agendaId: number, version: string, kind: ConsentKind = "PRIVACY") {
    return tx.captacaoConsentVersion.findUnique({
      where: { agendaId_kind_version: { agendaId, kind, version } },
      select: { version: true, noticeSha256: true },
    });
  }

  static async listVersions(tx: Client, agendaId: number): Promise<string[]> {
    const rows = await tx.captacaoConsentVersion.findMany({ where: { agendaId }, select: { version: true } });
    return rows.map((r) => r.version);
  }

  static create(
    tx: Client,
    data: { agendaId: number; kind?: ConsentKind; version: string; noticeText: string; noticeSha256: string; createdAt: Date },
  ) {
    return tx.captacaoConsentVersion.create({ data, select: { id: true } });
  }
}
