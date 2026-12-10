/**
 * Página de agendamento: leitura/gravação da configuração única (só gestão) e leitura pública (whitelist).
 * Auditoria (só nomes dos campos, nunca valores) na mesma transação: UPDATE_BOOKING_PAGE.
 */
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoPaginaModel } from "../infra/CaptacaoPaginaAgendamento.ts";
import { BookingPageInputSchema, changedFields, toPublicBookingPage, type BookingPageDto, type PublicBookingPageDto } from "../domain/captacaoPagina.ts";
import { assertManagement, type Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { chamada } from "../../chamada/public/index.ts";
import { captacaoSetting } from "./captacaoConfig.ts";
import { parseOrThrow, validationError } from "./captacaoErrors.ts";

/** Serviços exibidos na vitrine: todos têm de ser da empresa do contexto (id de outra empresa = mesmo erro de id inexistente). */
async function assertServicesInTenant(serviceIds: readonly number[]) {
  const ids = [...new Set(serviceIds)];
  const found = await Promise.all(ids.map((id) => chamada.findService(id)));
  if (found.some((s) => s === null)) throw validationError({ serviceIds: "Serviço não encontrado" });
}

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
  // Lê (e, no 1º acesso da empresa, cria) a página fora da transação; só os serviços NOVOS precisam existir na empresa
  // (um id já gravado que sumiu depois não impede salvar o resto).
  const stored = await CaptacaoPaginaModel.get();
  await assertServicesInTenant(input.serviceIds.filter((id) => !stored.serviceIds.includes(id)));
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
