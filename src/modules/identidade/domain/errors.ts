/**
 * Erros de negócio da identidade, sem acoplamento a HTTP: `kind` é mapeado para status na camada http
 * (validation 400, unauthenticated 401, forbidden 403, not_found 404, conflict 409, invalid 422).
 * As mensagens são genéricas (nunca revelam se um usuário/e-mail existe).
 */
export type IdentidadeErrorKind = "validation" | "unauthenticated" | "forbidden" | "not_found" | "conflict" | "invalid";

export class IdentidadeError extends Error {
  constructor(
    readonly kind: IdentidadeErrorKind,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "IdentidadeError";
  }
}

const INVALID_CREDENTIALS_MESSAGE = "Credenciais inválidas";

export const identidadeError = {
  validation: (message = "Dados inválidos", code = "VALIDATION") => new IdentidadeError("validation", code, message),
  invalidCredentials: () => new IdentidadeError("unauthenticated", "INVALID_CREDENTIALS", INVALID_CREDENTIALS_MESSAGE),
  invalidSession: () => new IdentidadeError("unauthenticated", "INVALID_SESSION", "Sessão inválida ou expirada"),
  forbidden: (message = "Sem permissão para esta operação", code = "FORBIDDEN") => new IdentidadeError("forbidden", code, message),
  notFound: (message = "Registro não encontrado") => new IdentidadeError("not_found", "NOT_FOUND", message),
  conflict: (code: string, message: string) => new IdentidadeError("conflict", code, message),
  invalid: (code: string, message: string) => new IdentidadeError("invalid", code, message),
};
