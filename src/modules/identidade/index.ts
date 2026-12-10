/**
 * Módulo Identidade (autenticação local, usuários, papéis, empresas): o que a composição (app.ts / index.ts) usa.
 * Só src/app.ts e src/index.ts importam este arquivo (ver architecture.test.ts). Só importa a platform.
 *
 * Com AUTH_MODE=local registra o provider local (e o boot valida o AUTH_JWT_SECRET e sincroniza o catálogo);
 * no modo padrão `barramento` nada muda: os routers respondem 404 e o provider do barramento segue ativo.
 */
import { getAuthMode, registerAuthProvider } from "../../platform/auth/authPort.ts";
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { buildIdentidade } from "./compose.ts";
import { IDENTIDADE_PERMISSION_DEFS } from "./domain/permissions.ts";
import { Argon2PasswordHasher } from "./infra/Argon2PasswordHasher.ts";
import { JoseTokenService } from "./infra/JoseTokenService.ts";
import { PrismaUnitOfWork } from "./infra/PrismaUnitOfWork.ts";
import { RegistryPermissionCatalog } from "./infra/RegistryPermissionCatalog.ts";
import { assertAuthConfig, readAuthConfig, readJwtSecret } from "./infra/authConfig.ts";
import { createIpHasher } from "./infra/hashIp.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("identidade", IDENTIDADE_PERMISSION_DEFS);

const config = readAuthConfig();
const clock = { now: () => new Date() };
const secret = () => readJwtSecret();

const identidade = buildIdentidade({
  uow: new PrismaUnitOfWork(),
  hasher: new Argon2PasswordHasher(),
  tokens: new JoseTokenService({ secret, accessTtlSec: config.accessTtlSec, clock }),
  clock,
  catalog: new RegistryPermissionCatalog(),
  policy: config.policy,
  secureCookies: config.secureCookies,
  hashIp: createIpHasher(secret),
});

if (getAuthMode() === "local") registerAuthProvider(identidade.provider);

/** Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts (admin da identidade ANTES de /api/admin). */
export const routers = identidade.routers;

/**
 * Boot: com AUTH_MODE=local o AUTH_JWT_SECRET (>= 32 bytes) é obrigatório (lança e o processo não sobe) e o catálogo registrado
 * é sincronizado com a tabela `permissions` (falha só loga: o login segue; as FKs de papéis exigem o catálogo no banco).
 */
export async function bootChecks(): Promise<void> {
  assertAuthConfig();
  if (getAuthMode() !== "local") return;
  try {
    const n = await identidade.services.catalogo.sincronizar();
    console.log(`[identidade] catálogo de permissões sincronizado (${n} chaves)`);
  } catch (e) {
    console.error(`[identidade] falha ao sincronizar o catálogo de permissões: ${e instanceof Error ? e.message : String(e)}`);
  }
}
