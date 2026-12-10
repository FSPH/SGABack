import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";

/** Texto de consentimento versionado: aviso de privacidade, dados de saúde, autorização do responsável. */
export type ConsentKind = "PRIVACY" | "HEALTH" | "GUARDIAN";
export const CONSENT_KINDS: readonly ConsentKind[] = ["PRIVACY", "HEALTH", "GUARDIAN"];

/** Linha do ponteiro da versão vigente (uma por empresa). */
export type GlobalConsentHead = {
  currentVersion: string | null;
  updatedAt: Date | null;
  updatedBy: number | null;
};

export type GlobalConsentVersionRow = {
  id: number;
  kind: ConsentKind;
  version: string;
  noticeText: string;
  noticeSha256: string;
};

type HeadRaw = { current_version: string | null; updated_at: Date | null; updated_by: number | null };

const toHead = (row: HeadRaw | undefined): GlobalConsentHead =>
  row
    ? { currentVersion: row.current_version, updatedAt: row.updated_at, updatedBy: row.updated_by }
    : { currentVersion: null, updatedAt: null, updatedBy: null };

/**
 * Repositório do consentimento GLOBAL DA EMPRESA do contexto: ponteiro (head, uma linha por empresa e alvo de lock) e versões imutáveis
 * (só INSERT e leitura; UPDATE e DELETE são barrados por trigger no banco).
 */
export class CaptacaoGlobalConsentModel {
  /**
   * Garante a linha do ponteiro DA EMPRESA (criada sob demanda: empresa nova nasce com o consentimento vazio, fail-closed; o
   * UNIQUE(empresa_operadora_id) torna a criação idempotente e segura sob concorrência).
   */
  static async ensureHead(tx: Client): Promise<void> {
    await tx.$executeRaw`INSERT INTO "captacao_global_consent_head" ("empresa_operadora_id") VALUES (${currentEmpresaId()}) ON CONFLICT ("empresa_operadora_id") DO NOTHING`;
  }

  /** Leitura sem lock do ponteiro (GETs públicos/admin). Sem linha => global vazio. */
  static async readHead(client: Client = db()): Promise<GlobalConsentHead> {
    const rows = await client.$queryRaw<HeadRaw[]>`
      SELECT "current_version", "updated_at", "updated_by" FROM "captacao_global_consent_head" WHERE "empresa_operadora_id" = ${currentEmpresaId()}`;
    return toHead(Array.isArray(rows) ? rows[0] : undefined);
  }

  /**
   * `SELECT ... FOR SHARE` no ponteiro: o POST de agendamento segura a versão vigente até o fim da transação
   * (o PUT global, que pede FOR UPDATE, espera). Sem linha => global vazio.
   */
  static async lockShared(tx: Client): Promise<GlobalConsentHead> {
    const rows = await tx.$queryRaw<HeadRaw[]>`
      SELECT "current_version", "updated_at", "updated_by" FROM "captacao_global_consent_head" WHERE "empresa_operadora_id" = ${currentEmpresaId()} FOR SHARE`;
    return toHead(Array.isArray(rows) ? rows[0] : undefined);
  }

  /** `SELECT ... FOR UPDATE` no ponteiro: serializa os PUTs globais e espera os POSTs em andamento. */
  static async lockExclusive(tx: Client): Promise<GlobalConsentHead> {
    const rows = await tx.$queryRaw<HeadRaw[]>`
      SELECT "current_version", "updated_at", "updated_by" FROM "captacao_global_consent_head" WHERE "empresa_operadora_id" = ${currentEmpresaId()} FOR UPDATE`;
    return toHead(Array.isArray(rows) ? rows[0] : undefined);
  }

  /** Linhas (uma por tipo não vazio) de uma versão. */
  static async findVersion(client: Client, version: string): Promise<GlobalConsentVersionRow[]> {
    const rows = await client.captacaoGlobalConsentVersion.findMany({
      where: { version },
      select: { id: true, kind: true, version: true, noticeText: true, noticeSha256: true },
    });
    return rows as GlobalConsentVersionRow[];
  }

  static async createVersion(
    tx: Client,
    version: string,
    texts: { kind: ConsentKind; noticeText: string; noticeSha256: string }[],
    createdByUserId: number | null,
  ): Promise<void> {
    if (texts.length === 0) return;
    await tx.captacaoGlobalConsentVersion.createMany({
      data: texts.map((t) => ({ empresaOperadoraId: currentEmpresaId(), version, kind: t.kind, noticeText: t.noticeText, noticeSha256: t.noticeSha256, createdByUserId })),
    });
  }

  static async moveHead(tx: Client, version: string, userId: number | null, now: Date): Promise<void> {
    await tx.captacaoGlobalConsentHead.update({
      where: { empresaOperadoraId: currentEmpresaId() },
      data: { currentVersion: version, updatedBy: userId, updatedAt: now },
    });
  }

  /** Textos distintos usados pelas agendas ACTIVE: o que o global precisa cobrir (impacto/validação). */
  static activeAgendaPolicies(client: Client = db()) {
    return client.captacaoAgenda.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, publishedQuestionnaireId: true, minAge: true, acceptsMinors: true },
    });
  }
}
