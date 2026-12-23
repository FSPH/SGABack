/** O webhook não tem empresa no contexto: a leitura do template da resposta roda em runWithTenant(empresa da conversa), igual linkAgendamentoReal.ts. */
import { runWithTenant } from "../../../../platform/tenant/tenantContext.ts";
import { getMensagemTemplate, type MensagemTemplateDto } from "../../application/hemovidaMensagemTemplate.ts";
import type { ConvocacaoTemplateReader } from "../../application/hemovidaConvocacaoPorts.ts";
import type { RespostaTemplateReader } from "../../application/convocacaoConversaPorts.ts";

/** Convocação já roda em runWithTenant (rota admin autenticada): leitura direta. */
export const convocacaoTemplateReader: ConvocacaoTemplateReader = {
  async convocacao(empresaId) {
    return (await getMensagemTemplate(empresaId)).convocacaoTexto;
  },
};

const lerResposta = (id: number, campo: keyof MensagemTemplateDto) =>
  runWithTenant(id, async () => (await getMensagemTemplate(id))[campo]);

export const respostaTemplateReader: RespostaTemplateReader = {
  respostaSimComLink: (empresaId) => lerResposta(empresaId, "respostaSimTexto"),
  respostaNao: (empresaId) => lerResposta(empresaId, "respostaNaoTexto"),
};
