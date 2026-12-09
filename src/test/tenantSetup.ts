/**
 * Setup global dos testes (vitest `setupFiles`): o fluxo de cada arquivo de teste roda no contexto de tenant da empresa 1, como uma
 * requisição do modo barramento (o authMiddleware abre runWithTenant(1)). Assim os testes unitários com db() simulado exercitam código
 * que chama currentEmpresaId() sem repetir o wrapper em cada caso.
 *
 * Não se aplica onde o ISOLAMENTO é o assunto (arquivos em platform/tenant/, platform/auth/, modules/identidade/, `*.tenant.test.ts` e `*.pg.test.ts`): ali o teste monta
 * (ou ausenta) o contexto explicitamente. (aroundEach/beforeEach não funcionam em setupFiles nesta versão do vitest.)
 */
import { vi } from "vitest";
import { enterTenantForTests } from "../platform/tenant/tenantContext.ts";

// Modo barramento: a empresa Padrão é resolvida por slug no banco (barramentoProvider). Nos testes unitários, sem banco, 'padrao' é a empresa 1
// (os demais slugs seguem o resolver real, com o db() simulado de cada teste). vi.mock em setupFiles vale para todos os arquivos de teste.
vi.mock("../platform/tenant/empresaResolver.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../platform/tenant/empresaResolver.ts")>();
  return { ...original, resolveActiveEmpresaBySlug: (slug: string) => (slug === "padrao" ? Promise.resolve(1) : original.resolveActiveEmpresaBySlug(slug)) };
});

const file = String((globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__?.filepath ?? "");
const OPT_OUT = [/platform[/\\]tenant[/\\]/, /platform[/\\]auth[/\\]/, /modules[/\\]identidade[/\\]/, /\.tenant\.test\.ts$/, /\.pg\.test\.ts$/];

if (!OPT_OUT.some((re) => re.test(file))) enterTenantForTests(1);
