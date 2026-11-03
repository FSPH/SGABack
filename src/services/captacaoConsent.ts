/**
 * Prova de consentimento (LGPD): cada versão dos textos de consentimento de uma agenda (aviso de
 * privacidade, consentimento de dados de saúde, autorização do responsável) é gravada, imutável, com o
 * texto e o sha256; o agendamento guarda a versão e o sha256 de cada texto que o titular aceitou.
 * Os três textos compartilham a `consentVersion` da agenda (um único "pacote" que o site ecoa no POST).
 *
 * Regra: mudou qualquer um dos textos => a versão muda. Se o admin não trocou a versão junto, ela sobe sozinha
 * (+1 no sufixo numérico: "v1" -> "v2", "2026-01" -> "2026-02"; sem sufixo numérico ganha "-2").
 */
import { createHash } from "crypto";
import type { Client } from "../models/CaptacaoAgenda.ts";
import { CaptacaoConsentVersionModel, type ConsentKind } from "../models/CaptacaoConsentVersion.ts";
import { hasPrivacyNotice } from "../shared/captacao.ts";
import { CaptacaoError } from "./captacaoErrors.ts";

const MAX_VERSION_LENGTH = 40;

export function noticeSha256(notice: string): string {
  return createHash("sha256").update(notice, "utf8").digest("hex");
}

/** Próxima versão (+1 no sufixo numérico, preservando zeros à esquerda). */
export function bumpConsentVersion(version: string): string {
  const match = /^(.*?)(\d+)$/.exec(version);
  if (!match) return `${version}-2`.slice(-MAX_VERSION_LENGTH);
  const [, prefix, digits] = match;
  const next = String(BigInt(digits) + 1n).padStart(digits.length, "0");
  return `${prefix}${next}`.slice(-MAX_VERSION_LENGTH);
}

/** Primeira versão após `current` que ainda não existe para a agenda (versões são imutáveis). */
export function nextFreeConsentVersion(current: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let candidate = bumpConsentVersion(current);
  for (let i = 0; used.has(candidate) && i < 1000; i++) candidate = bumpConsentVersion(candidate);
  return candidate;
}

const VERSION_TAKEN = () =>
  new CaptacaoError(409, "CONSENT_VERSION_TAKEN", "Esta versão do aviso já existe com outro texto; use outra versão", {
    consentVersion: "Versão já usada com outro texto",
  });

/**
 * Grava a versão (agenda, tipo, versão, texto). Já existe com o MESMO texto => nada a fazer; com texto
 * diferente => 409 (uma versão publicada nunca muda de conteúdo). Chamar com a agenda travada.
 */
export async function recordConsentVersion(
  tx: Client,
  agendaId: number,
  version: string,
  notice: string | null | undefined,
  now: Date,
  kind: ConsentKind = "PRIVACY",
) {
  if (!hasPrivacyNotice(notice)) return;
  const text = notice!;
  const sha = noticeSha256(text);
  const existing = await CaptacaoConsentVersionModel.find(tx, agendaId, version, kind);
  if (existing) {
    if (existing.noticeSha256 !== sha) throw VERSION_TAKEN();
    return;
  }
  await CaptacaoConsentVersionModel.create(tx, { agendaId, kind, version, noticeText: text, noticeSha256: sha, createdAt: now });
}

/** Textos de consentimento de uma agenda, por tipo. */
export type ConsentTexts = {
  privacyNotice?: string | null;
  healthConsentText?: string | null;
  guardianConsentText?: string | null;
};

const TEXT_FIELDS: ReadonlyArray<[keyof ConsentTexts, ConsentKind]> = [
  ["privacyNotice", "PRIVACY"],
  ["healthConsentText", "HEALTH"],
  ["guardianConsentText", "GUARDIAN"],
];

/** Grava, sob a mesma versão, todos os textos presentes (os vazios não entram). */
export async function recordConsentBundle(tx: Client, agendaId: number, version: string, texts: ConsentTexts, now: Date) {
  for (const [field, kind] of TEXT_FIELDS) await recordConsentVersion(tx, agendaId, version, texts[field], now, kind);
}

/** Algum texto de consentimento muda com o patch (campo ausente no patch = não muda). */
export function consentTextsChanged(current: ConsentTexts, patch: Partial<ConsentTexts>): boolean {
  return TEXT_FIELDS.some(([field]) => patch[field] !== undefined && (patch[field] ?? null) !== (current[field] ?? null));
}

/**
 * Versão final de um update: se algum texto de consentimento mudou e o admin não trocou a versão, sobe
 * automaticamente para a próxima livre. Devolve a versão a gravar na agenda.
 */
export async function resolveConsentVersion(
  tx: Client,
  agendaId: number,
  current: { consentVersion: string } & ConsentTexts,
  patch: { consentVersion?: string } & Partial<ConsentTexts>,
): Promise<string> {
  const requested = patch.consentVersion ?? current.consentVersion;
  if (!consentTextsChanged(current, patch) || requested !== current.consentVersion) return requested;
  return nextFreeConsentVersion(current.consentVersion, await CaptacaoConsentVersionModel.listVersions(tx, agendaId));
}
