/** O webhook não tem empresa no contexto: a leitura do template da resposta roda em runWithTenant(empresa da conversa), igual linkAgendamentoReal.ts. */
import { runWithTenant } from "../../../../platform/tenant/tenantContext.ts";
import { getMensagemTemplate, type MensagemTemplateDto } from "../../application/hemovidaMensagemTemplate.ts";
import type { ConvocacaoTemplateReader } from "../../application/hemovidaConvocacaoPorts.ts";
import type { RespostaTemplateReader } from "../../application/convocacaoConversaPorts.ts";
import type { TipoPersonalizavel } from "../../domain/convocacaoRespostaTexto.ts";

/** Convocação já roda em runWithTenant (rota admin autenticada): leitura direta. */
export const convocacaoTemplateReader: ConvocacaoTemplateReader = {
  async convocacao(empresaId) {
    return (await getMensagemTemplate(empresaId)).convocacaoTexto;
  },
};

/** Tipo de resposta personalizável => coluna do template (o `satisfies` obriga a cobrir todo TipoPersonalizavel). */
const CAMPO_DO_TIPO = {
  RESPOSTA_SIM: "respostaSimTexto",
  RESPOSTA_SIM_SEM_AGENDA: "respostaSimSemAgendaTexto",
  RESPOSTA_NAO: "respostaNaoTexto",
  PERMANENCIA_MANTIDA: "permanenciaMantidaTexto",
  CONFIRMA_BLOQUEIO: "confirmaBloqueioTexto",
} as const satisfies Record<TipoPersonalizavel, keyof MensagemTemplateDto>;

export const respostaTemplateReader: RespostaTemplateReader = {
  personalizado: (empresaId, tipo) =>
    runWithTenant(empresaId, async () => (await getMensagemTemplate(empresaId))[CAMPO_DO_TIPO[tipo]]),
};
