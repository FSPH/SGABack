/**
 * Hash do CPF do doador (Hemovida) para o espelho: HMAC-SHA256 com CAPTACAO_PEPPER sobre os 11 dígitos.
 * Minimização (LGPD): o CPF em claro nunca chega ao Postgres; só serve para comparar com o CPF informado no agendamento.
 * Sem pepper (ausente ou curto) não há hash: o espelho fica sem CPF e a aptidão por tempo responde "não encontrado".
 */
import { createHmac } from "node:crypto";

const MIN_PEPPER_LENGTH = 32;

export type CpfHasher = (cpfDigits: string) => string;

export function cpfHasherFromEnv(env: NodeJS.ProcessEnv = process.env): CpfHasher | null {
  const pepper = env.CAPTACAO_PEPPER;
  if (!pepper || pepper.length < MIN_PEPPER_LENGTH) return null;
  return (cpfDigits) => createHmac("sha256", pepper).update(`hemovida-cpf:${cpfDigits}`, "utf8").digest("hex");
}
