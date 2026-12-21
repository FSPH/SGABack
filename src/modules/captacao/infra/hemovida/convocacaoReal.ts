/**
 * Caso de uso `convocar` composto com os adapters reais (usado pelo controller manual e pelo gatilho automático do alerta de estoque).
 * Os doadores vêm do espelho (Postgres) e o gate de frescor bloqueia (503) se o espelho nunca sincronizou ou está defasado.
 */
import { isWhatsAppEnabled } from "../../../../platform/whatsapp/whatsapp.ts";
import { captacaoSetting } from "../../application/captacaoConfig.ts";
import { createConvocar } from "../../application/hemovidaConvocacao.ts";
import { hemovidaConvocacaoRepository } from "./HemovidaConvocacaoRepository.ts";
import { hemocentroNomeReader } from "./hemocentroNome.ts";
import { queryEstoque } from "./estoqueQuery.ts";
import { convocaveisReader, dddPrioritarioEmpresa, frescorEspelho } from "./hemovidaDoadoresCompose.ts";

export const convocarReal = createConvocar({
  estoque: { ler: (empresaId) => queryEstoque(empresaId, true) },
  doadores: convocaveisReader,
  espelho: frescorEspelho,
  hemocentro: hemocentroNomeReader,
  repo: hemovidaConvocacaoRepository,
  clock: { now: () => new Date() },
  cooldownDias: () => captacaoSetting("convocacaoCooldownDias"),
  dddPrioritario: dddPrioritarioEmpresa,
  whatsappHabilitado: isWhatsAppEnabled,
  demo: () => process.env.HEMOVIDA_DEMO === "1",
});
