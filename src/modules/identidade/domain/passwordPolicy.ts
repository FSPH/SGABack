/** Política de senha (mínimo 10 caracteres; teto de 128 evita DoS no hasher). */
const PASSWORD_MIN_LENGTH = 10;
const PASSWORD_MAX_LENGTH = 128;

/** Motivo da recusa, ou null quando a senha atende à política. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== "string") return "Senha inválida";
  if (password.length < PASSWORD_MIN_LENGTH) return `A senha deve ter ao menos ${PASSWORD_MIN_LENGTH} caracteres`;
  if (password.length > PASSWORD_MAX_LENGTH) return `A senha deve ter no máximo ${PASSWORD_MAX_LENGTH} caracteres`;
  if (password.trim().length === 0) return "Senha inválida";
  return null;
}
