import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import { CONVOCACAO_AUTO_DEFAULTS, type ConvocacaoAutoConfig, type ConvocacaoAutoInput } from "../domain/convocacaoAutomatica.ts";

/** Configuração (1 linha por empresa) da convocação automática de doadores. Escopada pela empresa do contexto; sem linha = padrão (desligada). */
export class CaptacaoConvocacaoAutomaticaModel {
  /** Só leitura (não cria): usada pelo gatilho do alerta de estoque e pela convocação manual (DDD). */
  static async get(): Promise<ConvocacaoAutoConfig> {
    const row = await db().captacaoConvocacaoAutoConfig.findUnique({ where: { empresaOperadoraId: currentEmpresaId() } });
    return row
      ? { enabled: row.enabled, dddPrioritario: row.dddPrioritario, updatedAt: row.updatedAt.toISOString() }
      : { ...CONVOCACAO_AUTO_DEFAULTS, updatedAt: null };
  }

  static async save(input: ConvocacaoAutoInput, userId: number | null, now: Date, client: Client = db()): Promise<void> {
    const empresaOperadoraId = currentEmpresaId();
    await client.captacaoConvocacaoAutoConfig.upsert({
      where: { empresaOperadoraId },
      create: { empresaOperadoraId, ...input, updatedAt: now, updatedBy: userId },
      update: { ...input, updatedAt: now, updatedBy: userId },
    });
  }
}
