/**
 * Import por efeito colateral para suítes que usam o authMiddleware REAL no modo barramento: o provider só concede chaves
 * registradas no catálogo, e o registro normalmente acontece em modules/chamada/index.ts (composição), que esses testes não importam.
 * Idempotente (mesmo módulo).
 */
import { registerPermissions } from "../platform/auth/permissionRegistry.ts";
import { CHAMADA_PERMISSION_DEFS } from "../modules/chamada/domain/permissions.ts";

registerPermissions("chamada", CHAMADA_PERMISSION_DEFS);
// A Captação também usa guards por permissão: o catálogo dela entra junto (o provider barramento só concede chaves registradas).
import { CAPTACAO_PERMISSION_DEFS } from "../modules/captacao/domain/permissions.ts";

registerPermissions("captacao", CAPTACAO_PERMISSION_DEFS);
