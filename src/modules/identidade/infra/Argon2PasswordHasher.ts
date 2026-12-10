import type { PasswordHasher } from "../application/ports.ts";

/**
 * Hash de senha argon2id (@node-rs/argon2, parâmetros padrão da lib = mínimo OWASP: m=19 MiB, t=2, p=1) atrás da porta
 * PasswordHasher. Import tardio: o binário nativo só carrega quando o login é usado (modo barramento não o toca).
 */
export class Argon2PasswordHasher implements PasswordHasher {
  private lib: Promise<typeof import("@node-rs/argon2")> | null = null;

  private load() {
    return (this.lib ??= import("@node-rs/argon2"));
  }

  async hash(password: string): Promise<string> {
    return (await this.load()).hash(password);
  }

  async verify(hash: string, password: string): Promise<boolean> {
    try {
      return await (await this.load()).verify(hash, password);
    } catch {
      return false; // hash malformado: nunca lança para o chamador
    }
  }
}
