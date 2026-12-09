/**
 * Setup global dos testes (vitest `setupFiles`): o fluxo de cada arquivo de teste roda no contexto de tenant da empresa 1, como uma
 * requisição do modo barramento (o authMiddleware abre runWithTenant(1)). Assim os testes unitários com db() simulado exercitam código
 * que chama currentEmpresaId() sem repetir o wrapper em cada caso.
 *
 * Não se aplica onde o ISOLAMENTO é o assunto (arquivos em platform/tenant/, platform/auth/, modules/identidade/, `*.tenant.test.ts` e `*.pg.test.ts`): ali o teste monta
 * (ou ausenta) o contexto explicitamente. (aroundEach/beforeEach não funcionam em setupFiles nesta versão do vitest.)
 */
import { enterTenantForTests } from "../platform/tenant/tenantContext.ts";

const file = String((globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__?.filepath ?? "");
const OPT_OUT = [/platform[/\\]tenant[/\\]/, /platform[/\\]auth[/\\]/, /modules[/\\]identidade[/\\]/, /\.tenant\.test\.ts$/, /\.pg\.test\.ts$/];

if (!OPT_OUT.some((re) => re.test(file))) enterTenantForTests(1);
