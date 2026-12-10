import type { CatalogoService } from "./CatalogoService.ts";
import type { ContaService } from "./ContaService.ts";
import type { ReguaService } from "./ReguaService.ts";

export interface CobrancaServices {
  readonly catalogo: CatalogoService;
  readonly regua: ReguaService;
  readonly contas: ContaService;
}
