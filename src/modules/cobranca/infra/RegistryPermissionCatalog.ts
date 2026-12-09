import { listPermissions } from "../../../platform/auth/permissionRegistry.ts";
import type { PermissionRegistryPort } from "../application/ports.ts";

/** O registro de permissões da platform (cada módulo registra as suas chaves no boot). */
export class RegistryPermissionCatalog implements PermissionRegistryPort {
  list() {
    return listPermissions();
  }
}
