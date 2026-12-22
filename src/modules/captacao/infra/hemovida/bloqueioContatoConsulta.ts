/**
 * Adapter Prisma da consulta do bloqueio global de contato (porta ConsultaBloqueioContato), usada pela seleção da convocação e pelo
 * worker antes de cada envio. hemovida_bloqueio_contato é global (sem empresa; globalScope no tenantScope): db() não filtra.
 * A lista de chaves é consultada em lotes (o modo TODOS pode ter milhares de doadores, até 2 chaves cada na rotação).
 */
import { db } from "../../../../platform/db/prisma.ts";
import type { ConsultaBloqueioContato } from "../../application/convocacaoConversaPorts.ts";

export const LOTE_CHAVES_BLOQUEIO = 5_000;

export const bloqueioContatoConsulta: ConsultaBloqueioContato = {
  async bloqueadas(chaves) {
    const unicas = [...new Set(chaves)];
    const out = new Set<string>();
    for (let i = 0; i < unicas.length; i += LOTE_CHAVES_BLOQUEIO) {
      const rows = await db().hemovidaBloqueioContato.findMany({
        where: { telefoneChave: { in: unicas.slice(i, i + LOTE_CHAVES_BLOQUEIO) } },
        select: { telefoneChave: true },
      });
      for (const r of rows) out.add(r.telefoneChave);
    }
    return out;
  },
};
