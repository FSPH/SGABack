import type { AssinaturaService } from "./AssinaturaService.ts";
import type { CatalogoService } from "./CatalogoService.ts";
import type { ContaService } from "./ContaService.ts";
import type { ReconciliacaoService } from "./ReconciliacaoService.ts";
import type { ReguaService } from "./ReguaService.ts";
import type { WebhookService } from "./WebhookService.ts";

export interface CobrancaServices {
  readonly catalogo: CatalogoService;
  readonly regua: ReguaService;
  readonly contas: ContaService;
  readonly assinatura: AssinaturaService;
  readonly webhook: WebhookService;
  readonly reconciliacao: ReconciliacaoService;
}
