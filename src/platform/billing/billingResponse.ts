/** Resposta HTTP do bloqueio por cobrança (402 + X-Billing-State), compartilhada pelo authMiddleware e pelos resolvers públicos. */
import type { Context } from "hono";
import { BILLING_BLOCK_STATUS, BILLING_STATE_HEADER, billingStateHeader, blockedBody, checkAccess, isBlocked, type AccessBlocked, type AccessDecision } from "./accessGate.ts";

/** Marca o X-Billing-State (estados não-ATIVA) na resposta atual. */
export function applyBillingHeader(c: Context, decision: AccessDecision): void {
  const state = billingStateHeader(decision);
  if (state) c.header(BILLING_STATE_HEADER, state);
}

export function billingBlockedResponse(c: Context, decision: AccessBlocked): Response {
  applyBillingHeader(c, decision);
  return c.json(blockedBody(decision), BILLING_BLOCK_STATUS);
}

/**
 * Superfície `publico` (totem, painel, acompanhamento, agendamento sem login, vídeos): a empresa já foi resolvida pelo recurso.
 * Devolve a resposta 402 quando o gate não libera; null quando pode seguir (o header X-Billing-State já foi marcado).
 */
export async function publicAccessBlock(c: Context, empresaId: number): Promise<Response | null> {
  const decision = await checkAccess(empresaId, "publico");
  if (isBlocked(decision)) return billingBlockedResponse(c, decision);
  applyBillingHeader(c, decision);
  return null;
}
