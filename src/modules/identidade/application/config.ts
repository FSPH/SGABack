import type { LockoutPolicy } from "../domain/usuario.ts";

/** Parâmetros de política usados pelos casos de uso (lidos do ambiente em infra/authConfig.ts). */
export interface AuthPolicy {
  readonly lockout: LockoutPolicy;
  /** Validade de cada refresh token (ms). */
  readonly refreshTtlMs: number;
  /**
   * Janela (ms) em que reapresentar um refresh JÁ rotacionado (corrida legítima: duas abas/requisições) NÃO revoga a família: devolve
   * só um access novo, sem novo refresh. 0 desliga. Fora da janela o reuso revoga a família inteira.
   */
  readonly refreshGraceMs: number;
}
