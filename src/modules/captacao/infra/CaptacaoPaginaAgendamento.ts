import { db } from "../../../platform/db/prisma.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import type { BookingPageInput } from "../domain/captacaoPagina.ts";

export type BookingPageRow = BookingPageInput & { updatedAt: Date | null };

/** Linha única da Página de agendamento (id = 1). Sem linha => padrões do banco. */
export class CaptacaoPaginaModel {
  static async get(client: Client = db()): Promise<BookingPageRow> {
    const row = await client.captacaoPaginaAgendamento.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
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
      where: { id: 1 },
      create: { id: 1, ...input, updatedAt: now, updatedBy: userId },
      update: { ...input, updatedAt: now, updatedBy: userId },
    });
  }
}
