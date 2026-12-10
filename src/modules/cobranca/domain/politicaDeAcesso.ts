/**
 * Política de acesso (tabela em código): para cada estado, quais SUPERFÍCIES ficam liberadas.
 *  ISENTA/TRIAL/ATIVA/AVISO: tudo (AVISO só mostra banner). RESTRITA: bloqueia admin_escrita (cadastros); mantém leitura, operação, público e jobs.
 *  SUSPENSA/CORTADA: só auth_assinatura (o admin consegue pagar); leitura, escrita, operação e público negados; jobs pulados.
 * Dados são mantidos; ao pagar, a reavaliação reativa na hora.
 */
import type { AccessDecision, BillingBlockCode, BillingSurface } from "../../../platform/billing/accessGate.ts";
import type { EstadoAcesso } from "./estadoAcesso.ts";

const TUDO: Readonly<Record<BillingSurface, boolean>> = { auth_assinatura: true, admin_leitura: true, admin_escrita: true, operacao: true, publico: true, jobs: true };
const SO_ASSINATURA: Readonly<Record<BillingSurface, boolean>> = { auth_assinatura: true, admin_leitura: false, admin_escrita: false, operacao: false, publico: false, jobs: false };

export const POLITICA_DE_ACESSO: Readonly<Record<EstadoAcesso, Readonly<Record<BillingSurface, boolean>>>> = {
  ISENTA: TUDO,
  TRIAL: TUDO,
  ATIVA: TUDO,
  AVISO: TUDO,
  RESTRITA: { ...TUDO, admin_escrita: false },
  SUSPENSA: SO_ASSINATURA,
  CORTADA: SO_ASSINATURA,
};

export const superficiePermitida = (estado: EstadoAcesso, superficie: BillingSurface): boolean => POLITICA_DE_ACESSO[estado][superficie];

const MENSAGEM: Partial<Record<EstadoAcesso, { code: BillingBlockCode; message: string }>> = {
  RESTRITA: { code: "BILLING_RESTRICTED", message: "Cadastros bloqueados por pendência financeira. Regularize a assinatura para voltar a editar." },
  SUSPENSA: { code: "BILLING_SUSPENDED", message: "Acesso suspenso por pendência financeira. Regularize a assinatura para reativar." },
  CORTADA: { code: "BILLING_SUSPENDED", message: "Acesso suspenso por pendência financeira. Regularize a assinatura para reativar." },
};

/** Decisão para o gate (a platform só conhece a decisão, não a tabela). */
export function decidirAcesso(estado: EstadoAcesso, superficie: BillingSurface): AccessDecision {
  if (superficiePermitida(estado, superficie)) return { allowed: true, state: estado };
  const m = MENSAGEM[estado]!;
  return { allowed: false, state: estado, code: m.code, message: m.message };
}
