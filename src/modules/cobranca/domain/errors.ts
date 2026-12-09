/**
 * Erros de negócio da cobrança, sem acoplamento a HTTP: `kind` é mapeado para status na camada http
 * (validation 400, not_found 404, conflict 409, invalid 422).
 */
export type CobrancaErrorKind = "validation" | "not_found" | "conflict" | "invalid";

export class CobrancaError extends Error {
  constructor(
    readonly kind: CobrancaErrorKind,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CobrancaError";
  }
}

export const cobrancaError = {
  validation: (message = "Dados inválidos", code = "VALIDATION") => new CobrancaError("validation", code, message),
  notFound: (message = "Registro não encontrado") => new CobrancaError("not_found", "NOT_FOUND", message),
  conflict: (code: string, message: string) => new CobrancaError("conflict", code, message),
  invalid: (code: string, message: string) => new CobrancaError("invalid", code, message),
};
