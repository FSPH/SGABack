import { db } from "../../../platform/db/prisma.ts";
import { SCHEDULED_PRIORITY_CODE } from "./types.ts";

/** Catálogo `priority_types` indexado por código (nome/emoji exibíveis). */
export type PriorityCatalog = Map<string, { name: string; emoji: string; icon: string | null; level: number }>;

/** Campos de prioridade expostos às telas (Display público e Operador). Nenhum dado pessoal. */
export interface PriorityInfo {
  priority_type: string | null;
  /** Nome legível do tipo (null para senha normal ou prioritária sem tipo). */
  priority_name: string | null;
  priority_emoji: string | null;
  /** Ícone Lucide do tipo (null = usa o emoji). */
  priority_icon: string | null;
}

/**
 * Uma consulta ao catálogo por request. Inclui tipos inativos (senhas antigas continuam rotuladas).
 * Falha de leitura nunca derruba a tela: cai no fallback (código do tipo).
 */
export async function loadPriorityCatalog(): Promise<PriorityCatalog> {
  try {
    const rows = await db().priorityType.findMany({ select: { code: true, name: true, emoji: true, icon: true, priorityLevel: true } });
    return new Map(rows.map((r: { code: string; name: string; emoji: string; icon: string | null; priorityLevel: number }) => [r.code, { name: r.name, emoji: r.emoji, icon: r.icon ?? null, level: r.priorityLevel ?? 1 }]));
  } catch (err) {
    console.warn("[priorityInfo] catálogo de prioridades indisponível:", (err as Error)?.message);
    return new Map();
  }
}

/** Resolve tipo/nome/emoji de uma senha. Fallback: código; "Agendado" para o tipo de sistema. */
export function resolvePriorityInfo(
  ticket: { isPriority?: boolean | null; priorityType?: string | null },
  catalog: PriorityCatalog,
): PriorityInfo {
  const code = ticket.priorityType ?? null;
  if (!ticket.isPriority || !code) return { priority_type: code, priority_name: null, priority_emoji: null, priority_icon: null };
  const entry = catalog.get(code);
  return {
    priority_type: code,
    priority_name: entry?.name ?? (code === SCHEDULED_PRIORITY_CODE ? "Agendado" : code),
    priority_emoji: entry?.emoji || null,
    priority_icon: entry?.icon ?? null,
  };
}
