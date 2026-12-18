/** Caso de uso `convocar` composto com os adapters reais (usado pelo controller manual e pelo gatilho automático do alerta de estoque). */
import { isWhatsAppEnabled } from "../../../../platform/whatsapp/whatsapp.ts";
import { captacaoSetting } from "../../application/captacaoConfig.ts";
import { createConvocar } from "../../application/hemovidaConvocacao.ts";
import { getDonors } from "../../application/hemovidaDonors.ts";
import { CaptacaoConvocacaoAutomaticaModel } from "../CaptacaoConvocacaoAutomatica.ts";
import { hemovidaConvocacaoRepository } from "./HemovidaConvocacaoRepository.ts";
import { hemocentroNomeReader } from "./hemocentroNome.ts";
import { queryEstoque } from "./estoqueQuery.ts";

export const convocarReal = createConvocar({
  estoque: { ler: (empresaId) => queryEstoque(empresaId, true) },
  doadores: { listar: (empresaId) => getDonors(empresaId) },
  hemocentro: hemocentroNomeReader,
  repo: hemovidaConvocacaoRepository,
  clock: { now: () => new Date() },
  cooldownDias: () => captacaoSetting("convocacaoCooldownDias"),
  // DDD prioritário da empresa (tela); lido no contexto de tenant de quem convoca (requisição manual ou gatilho automático).
  dddPrioritario: async () => (await CaptacaoConvocacaoAutomaticaModel.get()).dddPrioritario,
  whatsappHabilitado: isWhatsAppEnabled,
  demo: () => process.env.HEMOVIDA_DEMO === "1",
});
