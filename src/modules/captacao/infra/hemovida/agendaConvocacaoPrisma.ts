/**
 * Agendas vistas pela convocação por WhatsApp (adapter Prisma de AgendasConvocacaoReader) + a regra "agenda convocável" composta.
 * db() escopado pela empresa do contexto E a empresa explícita no filtro: agenda de outra empresa não aparece (=> NAO_ENCONTRADA).
 */
import type { Prisma } from "@prisma/client";
import { db } from "../../../../platform/db/prisma.ts";
import { createAgendaConvocavel, type AgendaConvocacao, type AgendasConvocacaoReader } from "../../application/convocacaoAgenda.ts";

const agendaSelect = {
  id: true,
  slug: true,
  name: true,
  status: true,
  timezone: true,
  unit: { select: { name: true } },
  campanha: {
    select: { name: true, status: true, startsOn: true, endsOn: true, bookingOpensAt: true, bookingClosesAt: true, audienceKind: true },
  },
} satisfies Prisma.CaptacaoAgendaSelect;

type Row = Prisma.CaptacaoAgendaGetPayload<{ select: typeof agendaSelect }>;

function toAgenda(r: Row): AgendaConvocacao {
  const { campanha: c } = r;
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    status: r.status,
    timezone: r.timezone,
    unidade: r.unit?.name ?? null,
    campanha: c
      ? {
          nome: c.name,
          status: c.status,
          startsOn: c.startsOn,
          endsOn: c.endsOn,
          bookingOpensAt: c.bookingOpensAt,
          bookingClosesAt: c.bookingClosesAt,
          audienceKind: c.audienceKind,
        }
      : null,
  };
}

export const agendasConvocacaoReader: AgendasConvocacaoReader = {
  async buscar(empresaId, id) {
    const row = await db().captacaoAgenda.findFirst({ where: { id, empresaOperadoraId: empresaId }, select: agendaSelect });
    return row ? toAgenda(row) : null;
  },
  async listarAtivas(empresaId) {
    const rows = await db().captacaoAgenda.findMany({
      where: { empresaOperadoraId: empresaId, status: "ACTIVE" },
      select: agendaSelect,
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    return rows.map(toAgenda);
  },
};

export const agendaConvocavel = createAgendaConvocavel({ reader: agendasConvocacaoReader, clock: { now: () => new Date() } });
