/**
 * Link de agendamento da convocação por WhatsApp: regra ÚNICA de "link ativo" (prefill e marcação de uso usam a mesma) e a marcação de
 * uso no agendamento concluído. Ativo = hash do token na empresa do caminho, dentro da validade e AINDA NÃO usado (link_usado_em nulo):
 * depois do primeiro agendamento (ou da revogação no bloqueio do contato, que zera hash/validade) o link para de expor o prefill.
 */
import type { Prisma } from "@prisma/client";
import { hashToken, isWellFormedToken } from "../captacaoToken.ts";

export function linkConvocacaoAtivo(empresaId: number, tokenHash: string, agora: Date): Prisma.HemovidaConvocacaoConversaWhereInput {
  return { linkTokenHash: tokenHash, empresaOperadoraId: empresaId, linkExpiraEm: { gt: agora }, linkUsadoEm: null };
}

/**
 * Agendamento concluído a partir do link (`convocacaoToken` opcional no POST): grava link_usado_em na conversa, na MESMA transação do
 * agendamento. Token ausente, mal formado, de outra empresa, vencido ou já usado: nada muda e o agendamento segue (o campo é opcional e
 * nunca barra um agendamento normal). Devolve se marcou.
 */
export async function marcarLinkConvocacaoUsado(tx: Prisma.TransactionClient, empresaId: number, token: unknown, agora: Date): Promise<boolean> {
  if (!isWellFormedToken(token)) return false;
  const { count } = await tx.hemovidaConvocacaoConversa.updateMany({
    where: linkConvocacaoAtivo(empresaId, hashToken(token), agora),
    data: { linkUsadoEm: agora },
  });
  return count > 0;
}
