/**
 * Prefill do agendamento pelo link da convocação, composto com os adapters reais. Roda numa rota pública já em runWithTenant(empresa do
 * caminho) (tenantFromEmpresaPath): db() escopado + a empresa explícita no filtro, então um token de outra empresa simplesmente não acha.
 */
import { db } from "../../../../platform/db/prisma.ts";
import type { ConversaPorLinkReader } from "../../application/convocacaoConversaPorts.ts";
import { createPrefillConvocacao } from "../../application/convocacaoPrefill.ts";
import { hashToken, isWellFormedToken } from "../captacaoToken.ts";
import { linkConvocacaoAtivo } from "./convocacaoLink.ts";
import { lerDadosPrefill } from "./hemovidaDoadoresCompose.ts";

/** Link já usado num agendamento ou revogado no bloqueio do contato não acha (=> o mesmo 404 LINK_INVALIDO). */
export const conversaPorLinkReader: ConversaPorLinkReader = {
  async buscar(empresaId, tokenHash, agora) {
    const row = await db().hemovidaConvocacaoConversa.findFirst({
      where: linkConvocacaoAtivo(empresaId, tokenHash, agora),
      select: { registro: true, convocacao: { select: { agenda: { select: { slug: true } } } } },
    });
    return row ? { registro: row.registro, agendaSlug: row.convocacao.agenda?.slug ?? null } : null;
  },
};

export const prefillConvocacaoReal = createPrefillConvocacao({
  conversas: conversaPorLinkReader,
  doador: lerDadosPrefill,
  clock: { now: () => new Date() },
  bemFormado: isWellFormedToken,
  hash: hashToken,
});
