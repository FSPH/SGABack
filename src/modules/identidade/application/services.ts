import type { AtorResolver } from "./AtorResolver.ts";
import type { AuditoriaService } from "./AuditoriaService.ts";
import type { EmpresaAdminService } from "./EmpresaAdminService.ts";
import type { LoginService } from "./LoginService.ts";
import type { LogoutService } from "./LogoutService.ts";
import type { MeService } from "./MeService.ts";
import type { PermissaoCatalogService } from "./PermissaoCatalogService.ts";
import type { RefreshService } from "./RefreshService.ts";
import type { RoleAdminService } from "./RoleAdminService.ts";
import type { TrocarSenhaService } from "./TrocarSenhaService.ts";
import type { UsuarioAdminService } from "./UsuarioAdminService.ts";

/** Casos de uso da identidade, consumidos pela camada http (montados em compose.ts). */
export interface IdentidadeServices {
  readonly login: LoginService;
  readonly refresh: RefreshService;
  readonly logout: LogoutService;
  readonly trocarSenha: TrocarSenhaService;
  readonly me: MeService;
  readonly usuarios: UsuarioAdminService;
  readonly roles: RoleAdminService;
  readonly empresas: EmpresaAdminService;
  readonly catalogo: PermissaoCatalogService;
  readonly auditoria: AuditoriaService;
  readonly atores: AtorResolver;
}
