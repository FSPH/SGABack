/**
 * Convocação automática de doadores (admin): liga/desliga e DDD prioritário. Só o administrador chega aqui (guard
 * `sistema.notificacoes.gerir`). Auditoria: só NOMES de campos. Ao LIGAR não se envia nada na hora: o próximo ciclo do job de
 * estoque (a cada ~5 min) já convoca os tipos que estiverem críticos.
 */
import { db } from "../../../platform/db/prisma.ts";
import { isWhatsAppEnabled } from "../../../platform/whatsapp/whatsapp.ts";
import { ConvocacaoAutoInputSchema, changedConvocacaoAutoFields, type ConvocacaoAutoConfig, type ConvocacaoAutoInput } from "../domain/convocacaoAutomatica.ts";
import { CaptacaoConvocacaoAutomaticaModel as Model } from "../infra/CaptacaoConvocacaoAutomatica.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { parseOrThrow } from "./captacaoErrors.ts";

export type ConvocacaoAutoDto = ConvocacaoAutoConfig & { whatsappConfigured: boolean };

const toDto = (c: ConvocacaoAutoConfig): ConvocacaoAutoDto => ({ ...c, whatsappConfigured: isWhatsAppEnabled() });

export async function getConvocacaoAuto(): Promise<ConvocacaoAutoDto> {
  return toDto(await Model.get());
}

export async function updateConvocacaoAuto(body: unknown, actor: Actor): Promise<ConvocacaoAutoDto> {
  const input = parseOrThrow(ConvocacaoAutoInputSchema, body) as ConvocacaoAutoInput;
  const { updatedAt: _ignored, ...current } = await Model.get();
  const fields = changedConvocacaoAutoFields(current, input);
  if (fields.length > 0) {
    await db().$transaction(async (tx) => {
      await Model.save(input, actor.userId, actor.now, tx);
      await audit("UPDATE_CONVOCACAO_AUTOMATICA", actor.userId, actor.now, [{ details: { fields } }], tx);
    });
  }
  return toDto(await Model.get());
}
