/** O webhook não tem empresa no contexto: a leitura do template da resposta roda em runWithTenant(empresa da conversa), igual linkAgendamentoReal.ts. */
import { runWithTenant } from "../../../../platform/tenant/tenantContext.ts";
import { getMensagemTemplate } from "../../application/hemovidaMensagemTemplate.ts";
import type { ConvocacaoTemplateReader } from "../../application/hemovidaConvocacaoPorts.ts";
import type { RespostaTemplateReader } from "../../application/convocacaoConversaPorts.ts";

/** Convocação já roda em runWithTenant (rota admin autenticada): leitura direta. */
export const convocacaoTemplateReader: ConvocacaoTemplateReader = {
  async convocacao(empresaId) {
    return (await getMensagemTemplate(empresaId)).convocacaoTexto;
  },
};

export const respostaTemplateReader: RespostaTemplateReader = {
  async respostaSimComLink(empresaId) {
    return runWithTenant(empresaId, async () => (await getMensagemTemplate(empresaId)).respostaSimTexto);
  },
};
