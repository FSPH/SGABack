import type { Client } from "./CaptacaoAgenda.ts";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Campos já cifrados/derivados (a cifra e a chave vivem em services/captacaoDonor.ts). */
export type DonorRecord = {
  lookupKey: string;
  name: string;
  email: string;
  cpfEnc: string;
  phoneEnc: string | null;
  birthDateEnc: string | null;
  profileConsentAt: Date;
  profileConsentSha256: string;
};

const donorMetaSelect = {
  id: true,
  name: true,
  profileConsentAt: true,
  lastUsedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Cadastro de doador reutilizável (captacao_doadores) e seus códigos de recuperação (captacao_doador_codigos).
 * Só persistência: a regra (quando gravar, cifra, códigos) fica em services/captacaoDonor.ts. A busca é SEMPRE
 * por lookupKey (HMAC); nunca por campo cifrado.
 */
export class CaptacaoDoadorModel {
  static findByLookupKey(client: Client, lookupKey: string) {
    return client.captacaoDoador.findUnique({ where: { empresaOperadoraId_lookupKey: { empresaOperadoraId: currentEmpresaId(), lookupKey } } });
  }

  static findMetaByLookupKey(client: Client, lookupKey: string) {
    return client.captacaoDoador.findUnique({ where: { empresaOperadoraId_lookupKey: { empresaOperadoraId: currentEmpresaId(), lookupKey } }, select: donorMetaSelect });
  }

  /** Cria ou atualiza (só com e-mail verificado: confirmação por link). Não mexe em lastUsedAt. */
  static upsert(tx: Client, data: DonorRecord) {
    const { lookupKey, ...fields } = data;
    return tx.captacaoDoador.upsert({
      where: { empresaOperadoraId_lookupKey: { empresaOperadoraId: currentEmpresaId(), lookupKey } },
      create: { empresaOperadoraId: currentEmpresaId(), lookupKey, ...fields },
      update: fields,
      select: { id: true },
    });
  }

  static touch(tx: Client, id: number, now: Date) {
    return tx.captacaoDoador.update({ where: { id }, data: { lastUsedAt: now }, select: { id: true } });
  }

  /** Apaga o cadastro (os códigos saem por cascata). Devolve quantos foram apagados (0 ou 1). */
  static async deleteByLookupKey(tx: Client, lookupKey: string): Promise<number> {
    const { count } = await tx.captacaoDoador.deleteMany({ where: { lookupKey } });
    return count;
  }

  // ─── Códigos ────────────────────────────────────────────────────────────

  /** Soma das tentativas de verificação dos códigos do cadastro criados desde `since` (teto diário por cadastro). */
  static async sumAttemptsSince(tx: Client, donorId: number, since: Date): Promise<number> {
    const r = await tx.captacaoDoadorCodigo.aggregate({ where: { donorId, createdAt: { gte: since } }, _sum: { attempts: true } });
    return r._sum.attempts ?? 0;
  }

  /** Códigos ainda abertos do cadastro e da finalidade deixam de valer (só o mais novo vale). */
  static closeOpenCodes(tx: Client, donorId: number, purpose: string, now: Date) {
    return tx.captacaoDoadorCodigo.updateMany({ where: { donorId, purpose, usedAt: null }, data: { usedAt: now } });
  }

  static createCode(tx: Client, data: { donorId: number; codeHash: string; purpose: string; expiresAt: Date; ipHash: string | null }) {
    return tx.captacaoDoadorCodigo.create({ data: { empresaOperadoraId: currentEmpresaId(), ...data }, select: { id: true } });
  }

  /** O código mais novo, aberto (não usado, não vencido, tentativas restantes) da finalidade. */
  static findOpenCode(tx: Client, donorId: number, purpose: string, now: Date, maxAttempts: number) {
    return tx.captacaoDoadorCodigo.findFirst({
      where: { donorId, purpose, usedAt: null, expiresAt: { gt: now }, attempts: { lt: maxAttempts } },
      orderBy: { id: "desc" },
      select: { id: true, codeHash: true },
    });
  }

  /** Conta uma tentativa de forma atômica; false = o código já esgotou/foi usado (perdeu a corrida). */
  static async consumeAttempt(tx: Client, codeId: number, maxAttempts: number): Promise<boolean> {
    const { count } = await tx.captacaoDoadorCodigo.updateMany({
      where: { id: codeId, usedAt: null, attempts: { lt: maxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    return count > 0;
  }

  /** Uso único: só o primeiro que marcar vence. */
  static async markUsed(tx: Client, codeId: number, now: Date): Promise<boolean> {
    const { count } = await tx.captacaoDoadorCodigo.updateMany({ where: { id: codeId, usedAt: null }, data: { usedAt: now } });
    return count > 0;
  }

  static async deleteCodesExpiredBefore(cutoff: Date) {
    const { count } = await db().captacaoDoadorCodigo.deleteMany({ where: { expiresAt: { lt: cutoff } } });
    return count;
  }
}
