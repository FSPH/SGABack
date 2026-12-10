import { cobrancaError } from "../domain/errors.ts";

/** Motivo obrigatório (auditoria) das mudanças financeiras sensíveis: preço e régua. */
export function exigirMotivo(motivo: string | null | undefined): string {
  const m = motivo?.trim() ?? "";
  if (m.length < 3 || m.length > 300) throw cobrancaError.validation("Informe o motivo (3 a 300 caracteres)", "MOTIVO_REQUIRED");
  return m;
}
