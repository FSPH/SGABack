/** Assinatura Stripe vista pelo acesso (pura). Vigente = em dia para uso: active, trialing ou past_due (o atraso é medido pelas faturas em aberto). */
import type { AssinaturaFato } from "./avaliadorDeAcesso.ts";

const STATUS_VIGENTES: readonly string[] = ["active", "trialing", "past_due"];

export const statusVigente = (status: string): boolean => STATUS_VIGENTES.includes(status);

export interface AssinaturaBruta {
  readonly status: string;
  readonly currentPeriodEnd: Date | null;
  readonly canceledAt: Date | null;
}

export function fatoDeAssinatura(a: AssinaturaBruta | null): AssinaturaFato | null {
  if (!a) return null;
  const vigente = statusVigente(a.status);
  return { vigente, encerradaEm: vigente ? null : (a.canceledAt ?? a.currentPeriodEnd) };
}
