import { listPermissions } from "../../../platform/auth/permissionRegistry.ts";
import type { CatalogItem, PermissionCatalogPort } from "../application/ports.ts";

/** Catálogo = o registro de permissões da platform (cada módulo registra as suas chaves no boot). */
export class RegistryPermissionCatalog implements PermissionCatalogPort {
  list(): readonly CatalogItem[] {
    return listPermissions();
  }
}
