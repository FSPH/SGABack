/**
 * Contexto de tenant (empresa operadora) por requisição/job, via AsyncLocalStorage. O authMiddleware abre `runWithTenant` com a
 * empresa do AuthContext; a extensão do Prisma (db()) lê daqui. Fail-closed: `currentEmpresaId()` LANÇA sem contexto, nunca
 * assume uma empresa. `runUnscoped` é a saída explícita para identidade/infra/resolvers públicos (revisada em code review).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { checkAccess } from "../billing/accessGate.ts";

interface TenantStore {
  readonly empresaId: number | null;
  readonly unscoped: boolean;
}

const storage = new AsyncLocalStorage<TenantStore>();
/** SOMENTE testes (enterTenantForTests): contexto padrão quando não há AsyncLocalStorage ativo. Em produção é sempre null. */
let testDefault: TenantStore | null = null;
const current = (): TenantStore | undefined => storage.getStore() ?? testDefault ?? undefined;

export class TenantContextError extends Error {
  constructor(message = "Operação fora de um contexto de tenant (empresa)") {
    super(message);
    this.name = "TenantContextError";
  }
}

function assertEmpresaId(empresaId: number): void {
  if (!Number.isInteger(empresaId) || empresaId <= 0) throw new TenantContextError(`empresaId inválido: ${empresaId}`);
}

/** Executa `fn` (e tudo o que ela dispara, inclusive assíncrono) no escopo da empresa. */
export function runWithTenant<T>(empresaId: number, fn: () => T): T {
  assertEmpresaId(empresaId);
  return storage.run({ empresaId, unscoped: false }, fn);
}

/** Executa `fn` explicitamente SEM empresa (super-admin da plataforma): db() escopado falha fechado, mesmo com padrão de teste. */
export function runWithoutTenant<T>(fn: () => T): T {
  return storage.run({ empresaId: null, unscoped: false }, fn);
}

/** Empresa do contexto atual; lança TenantContextError se não houver (ou se estiver em runUnscoped). */
export function currentEmpresaId(): number {
  const store = current();
  if (!store || store.empresaId === null) throw new TenantContextError();
  return store.empresaId;
}

/** Há contexto de tenant ativo? (diagnóstico/logs; não use para decidir isolamento). */
export function hasTenantContext(): boolean {
  return current()?.empresaId != null;
}

/** Executa `fn` sem filtro de tenant (db() deixa de injetar empresa). Só para identidade/infra/resolvers públicos/scripts. */
export function runUnscoped<T>(fn: () => T): T {
  return storage.run({ empresaId: null, unscoped: true }, fn);
}

/**
 * USO EXCLUSIVO DE TESTES (src/test/tenantSetup.ts): define a empresa PADRÃO do processo de teste, usada só quando não há
 * runWithTenant/runUnscoped ativo (enterWith no setup não chega de forma confiável ao corpo dos testes). `null` remove o padrão.
 * Nunca chamar em código de produção.
 */
export function enterTenantForTests(empresaId: number | null): void {
  testDefault = empresaId === null ? null : { empresaId, unscoped: false };
}

/** A extensão do Prisma consulta isto: true dentro de runUnscoped. */
export function isUnscoped(): boolean {
  return current()?.unscoped === true;
}

export interface ForEachEmpresaOptions {
  readonly surface?: "jobs";
}

/**
 * Roda `fn` uma vez por empresa ATIVA, em sequência, cada uma no próprio contexto de tenant (jobs: outbox de e-mail, retenção,
 * varredura de salas). Falha em uma empresa não interrompe as demais; os erros são reportados em `onError` (padrão: console.error).
 * `options.surface = "jobs"`: pula as empresas que o gate de cobrança não libera para jobs (suspensa/cortada); a retenção/LGPD NÃO usa isso.
 */
export async function forEachEmpresa(
  fn: (empresaId: number) => Promise<void> | void,
  onError: (empresaId: number, error: unknown) => void = (id, e) =>
    console.error(`[tenant] job falhou para a empresa ${id}: ${e instanceof Error ? e.message : String(e)}`),
  options: ForEachEmpresaOptions = {},
): Promise<void> {
  // Import dinâmico: prisma.ts importa este arquivo (evita ciclo estático).
  const { dbUnscoped } = await import("../db/prisma.ts");
  const empresas = await dbUnscoped().empresaOperadora.findMany({ where: { isActive: true }, select: { id: true }, orderBy: { id: "asc" } });
  for (const { id } of empresas) {
    try {
      if (options.surface && !(await checkAccess(id, options.surface)).allowed) continue;
      await runWithTenant(id, () => fn(id));
    } catch (e) {
      onError(id, e);
    }
  }
}
