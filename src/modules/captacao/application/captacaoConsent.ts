/**
 * Prova de consentimento (LGPD): o hash do texto exato aceito. Os textos e as versões vivem em
 * captacaoConsentGlobal (configuração global, versões imutáveis); aqui fica só o cálculo do sha256,
 * SEM normalização (o hash é do texto exatamente como foi mostrado ao titular).
 */
import { createHash } from "crypto";

export function noticeSha256(notice: string): string {
  return createHash("sha256").update(notice, "utf8").digest("hex");
}
