/**
 * Textos de WhatsApp personalizados por empresa (hemovida_mensagem_template): leitura (null = padrão do código) e PATCH parcial,
 * validado (domain/hemovidaMensagemTemplate.ts) e auditado (UPDATE_MENSAGEM_TEMPLATE) na mesma transação da gravação.
 */
import { db } from "../../../platform/db/prisma.ts";
import { mensagemTemplateProblema, normalizarTemplate } from "../domain/hemovidaMensagemTemplate.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError } from "./captacaoErrors.ts";

export type MensagemTemplateDto = { convocacaoTexto: string | null; respostaSimTexto: string | null };
export type MensagemTemplatePatch = Partial<MensagemTemplateDto>;

const VAZIO: MensagemTemplateDto = { convocacaoTexto: null, respostaSimTexto: null };

export async function getMensagemTemplate(empresaId: number): Promise<MensagemTemplateDto> {
  const row = await db().hemovidaMensagemTemplate.findUnique({
    where: { empresaOperadoraId: empresaId },
    select: { convocacaoTexto: true, respostaSimTexto: true },
  });
  return row ? { convocacaoTexto: row.convocacaoTexto, respostaSimTexto: row.respostaSimTexto } : VAZIO;
}

export async function updateMensagemTemplate(
  empresaId: number,
  patch: MensagemTemplatePatch,
  actor: Pick<Actor, "userId" | "now">,
): Promise<MensagemTemplateDto> {
  const atual = await getMensagemTemplate(empresaId);
  const merged: MensagemTemplateDto = { ...atual, ...patch };
  const convocacaoTexto = normalizarTemplate(merged.convocacaoTexto);
  const respostaSimTexto = normalizarTemplate(merged.respostaSimTexto);
  if (convocacaoTexto) {
    const problema = mensagemTemplateProblema("convocacao", convocacaoTexto);
    if (problema) throw new CaptacaoError(422, "TEMPLATE_INVALIDO", problema, { convocacaoTexto: problema });
  }
  if (respostaSimTexto) {
    const problema = mensagemTemplateProblema("respostaSimComLink", respostaSimTexto);
    if (problema) throw new CaptacaoError(422, "TEMPLATE_INVALIDO", problema, { respostaSimTexto: problema });
  }
  const fields = (Object.keys(patch) as (keyof MensagemTemplatePatch)[]).filter((f) => merged[f] !== atual[f]);
  await db().$transaction(async (tx) => {
    await tx.hemovidaMensagemTemplate.upsert({
      where: { empresaOperadoraId: empresaId },
      create: { empresaOperadoraId: empresaId, convocacaoTexto, respostaSimTexto },
      update: { convocacaoTexto, respostaSimTexto },
    });
    await audit("UPDATE_MENSAGEM_TEMPLATE", actor.userId, actor.now, [{ details: { fields } }], tx);
  });
  return { convocacaoTexto, respostaSimTexto };
}
