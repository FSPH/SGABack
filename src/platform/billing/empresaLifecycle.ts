/**
 * Hook de ciclo de vida da empresa: a identidade avisa "empresa criada" sem conhecer a Cobrança, que registra aqui o que fazer (criar a
 * conta de cobrança em TRIAL). Chamar DEPOIS do commit. Nunca lança: falha só vai para o log (a conta é recriada sob demanda na reavaliação).
 */

export interface EmpresaLifecycleHooks {
  onEmpresaCreated(empresaId: number): Promise<void>;
}

let hooks: EmpresaLifecycleHooks | null = null;

export function registerEmpresaLifecycle(next: EmpresaLifecycleHooks): void {
  hooks = next;
}

/** Volta ao padrão sem hooks (testes). */
export function resetEmpresaLifecycle(): void {
  hooks = null;
}

export async function notifyEmpresaCreated(empresaId: number): Promise<void> {
  try {
    await hooks?.onEmpresaCreated(empresaId);
  } catch (e) {
    console.error(`[billing] criação da conta de cobrança falhou empresa=${empresaId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
