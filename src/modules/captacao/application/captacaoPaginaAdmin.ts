/**
 * Página de agendamento: leitura/gravação da configuração única (só gestão) e leitura pública (whitelist).
 * Auditoria (só nomes dos campos, nunca valores) na mesma transação: UPDATE_BOOKING_PAGE.
 */
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoPaginaModel } from "../infra/CaptacaoPaginaAgendamento.ts";
import { BookingPageInputSchema, changedFields, toPublicBookingPage, type BookingPageDto, type PublicBookingPageDto } from "../domain/captacaoPagina.ts";
import { assertManagement, type Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { captacaoSetting } from "./captacaoConfig.ts";
import { parseOrThrow } from "./captacaoErrors.ts";

const toDto = (row: Awaited<ReturnType<typeof CaptacaoPaginaModel.get>>): BookingPageDto => {
  const { updatedAt, ...rest } = row;
  return { ...rest, updatedAt: updatedAt ? updatedAt.toISOString() : null, confirmTtlMinutes: captacaoSetting("confirmTtlMinutes") };
};

export async function getBookingPage(actor: Actor): Promise<BookingPageDto> {
  assertManagement(actor);
  return toDto(await CaptacaoPaginaModel.get());
}

export async function updateBookingPage(body: unknown, actor: Actor): Promise<BookingPageDto> {
  assertManagement(actor);
  const input = parseOrThrow(BookingPageInputSchema, body);
  await db().$transaction(async (tx) => {
    const current = await CaptacaoPaginaModel.get(tx);
    const fields = changedFields(current, input);
    if (fields.length === 0) return;
    await CaptacaoPaginaModel.save(input, actor.userId, actor.now, tx);
    await audit("UPDATE_BOOKING_PAGE", actor.userId, actor.now, [{ details: { fields } }], tx);
  });
  return toDto(await CaptacaoPaginaModel.get());
}

/** Configuração pública (a página, o código de incorporação e as regras da vitrine). */
export async function getPublicBookingPage(): Promise<PublicBookingPageDto> {
  return toPublicBookingPage(await CaptacaoPaginaModel.get());
}
