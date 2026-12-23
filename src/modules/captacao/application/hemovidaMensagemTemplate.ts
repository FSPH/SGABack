/**
 * Textos de WhatsApp personalizados por empresa (hemovida_mensagem_template): leitura (null = padrão do código) e PATCH parcial,
 * validado (domain/hemovidaMensagemTemplate.ts) e auditado (UPDATE_MENSAGEM_TEMPLATE) na mesma transação da gravação.
 */
import { db } from "../../../platform/db/prisma.ts";
import { mensagemTemplateProblema, normalizarTemplate, type MensagemTemplateKind } from "../domain/hemovidaMensagemTemplate.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError } from "./captacaoErrors.ts";

export type MensagemTemplateDto = { convocacaoTexto: string | null; respostaSimTexto: string | null; respostaNaoTexto: string | null };
export type MensagemTemplatePatch = Partial<MensagemTemplateDto>;

type Campo = keyof MensagemTemplateDto;

/** Campo persistido => tipo de mensagem validado no domínio. A ordem define qual erro aparece primeiro. */
const CAMPO_KIND = {
  convocacaoTexto: "convocacao",
  respostaSimTexto: "respostaSimComLink",
  respostaNaoTexto: "respostaNao",
} as const satisfies Record<Campo, MensagemTemplateKind>;

const CAMPOS = Object.keys(CAMPO_KIND) as Campo[];

/** Monta um objeto com todos os campos a partir de uma função por campo. */
const porCampo = <T>(fn: (campo: Campo) => T): Record<Campo, T> =>
  Object.fromEntries(CAMPOS.map((c) => [c, fn(c)])) as Record<Campo, T>;

const VAZIO: MensagemTemplateDto = porCampo(() => null);
const SELECT = porCampo(() => true as const);

export async function getMensagemTemplate(empresaId: number): Promise<MensagemTemplateDto> {
  const row = await db().hemovidaMensagemTemplate.findUnique({ where: { empresaOperadoraId: empresaId }, select: SELECT });
  return row ? porCampo((c) => row[c]) : VAZIO;
}

export async function updateMensagemTemplate(
  empresaId: number,
  patch: MensagemTemplatePatch,
  actor: Pick<Actor, "userId" | "now">,
): Promise<MensagemTemplateDto> {
  const atual = await getMensagemTemplate(empresaId);
  const merged: MensagemTemplateDto = { ...atual, ...patch };
  const normalizado: MensagemTemplateDto = porCampo((c) => normalizarTemplate(merged[c]));
  for (const campo of CAMPOS) {
    const valor = normalizado[campo];
    const problema = valor === null ? null : mensagemTemplateProblema(CAMPO_KIND[campo], valor);
    if (problema) throw new CaptacaoError(422, "TEMPLATE_INVALIDO", problema, { [campo]: problema });
  }
  // compara o valor normalizado (pós-trim, vazio => null): só espaço a mais ou "" vs null não conta como alteração na auditoria
  const fields = CAMPOS.filter((c) => c in patch && normalizado[c] !== atual[c]);
  await db().$transaction(async (tx) => {
    await tx.hemovidaMensagemTemplate.upsert({
      where: { empresaOperadoraId: empresaId },
      create: { empresaOperadoraId: empresaId, ...normalizado },
      update: normalizado,
    });
    await audit("UPDATE_MENSAGEM_TEMPLATE", actor.userId, actor.now, [{ details: { fields } }], tx);
  });
  return normalizado;
}
