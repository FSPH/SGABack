import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import type { BookingPageInput } from "../domain/captacaoPagina.ts";
import { prismaCode } from "../../../platform/db/prismaErrors.ts";

export type BookingPageRow = BookingPageInput & { updatedAt: Date | null };

/** Página de agendamento DA EMPRESA do contexto (uma linha por empresa, criada sob demanda com os padrões do banco). */
export class CaptacaoPaginaModel {
  static async get(client: Client = db()): Promise<BookingPageRow> {
    const upsert = () => client.captacaoPaginaAgendamento.upsert({ where: { empresaOperadoraId: currentEmpresaId() }, create: { empresaOperadoraId: currentEmpresaId() }, update: {} });
    // Primeiro acesso da empresa: duas requisições simultâneas podem disputar a criação (o filtro de tenant impede o ON CONFLICT nativo);
    // a perdedora relê a linha da vencedora. (Dentro de transação o P2002 aborta a transação: o admin chama get() antes de abri-la.)
    const row = await upsert().catch((err) => {
      if (prismaCode(err) === "P2002") return upsert();
      throw err;
    });
    return {
      published: row.published, title: row.title, subtitle: row.subtitle, headerName: row.headerName, logoUrl: row.logoUrl,
      servicesMode: row.servicesMode as "all" | "selected", serviceIds: row.serviceIds,
      allowSaveData: row.allowSaveData, allowRecover: row.allowRecover, allowCancel: row.allowCancel,
      emptyMessage: row.emptyMessage, receiptMessage: row.receiptMessage, embedDomains: row.embedDomains, embedEvents: row.embedEvents,
      updatedAt: row.updatedAt,
    };
  }

  static async save(input: BookingPageInput, userId: number | null, now: Date, client: Client = db()): Promise<void> {
    await client.captacaoPaginaAgendamento.upsert({
      where: { empresaOperadoraId: currentEmpresaId() },
      create: { empresaOperadoraId: currentEmpresaId(), ...input, updatedAt: now, updatedBy: userId },
      update: { ...input, updatedAt: now, updatedBy: userId },
    });
  }
}
