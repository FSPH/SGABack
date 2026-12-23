/**
 * Textos de WhatsApp personalizados por empresa (hemovida_mensagem_template): leitura (null = padrão do código) e PATCH parcial,
 * validado (domain/hemovidaMensagemTemplate.ts) e auditado (UPDATE_MENSAGEM_TEMPLATE) na mesma transação da gravação.
 * `getMensagemModelo`: o que a tela mostra como padrão/sufixo de cada campo, estático do código (sem banco nem empresa).
 */
import { db } from "../../../platform/db/prisma.ts";
import { modeloResposta, textoResposta } from "../domain/convocacaoRespostaTexto.ts";
import { TEMPLATE_CONVOCACAO } from "../domain/hemovidaConvocacao.ts";
import {
  MENSAGEM_TEMPLATE_MAX,
  MENSAGEM_TEMPLATE_VARS,
  mensagemTemplateMax,
  mensagemTemplateProblema,
  normalizarTemplate,
  type MensagemTemplateKind,
} from "../domain/hemovidaMensagemTemplate.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError } from "./captacaoErrors.ts";

export type MensagemTemplateDto = {
  convocacaoTexto: string | null;
  respostaSimTexto: string | null;
  respostaSimSemAgendaTexto: string | null;
  respostaNaoTexto: string | null;
  permanenciaMantidaTexto: string | null;
  confirmaBloqueioTexto: string | null;
};
export type MensagemTemplatePatch = Partial<MensagemTemplateDto>;

export type CampoMensagem = keyof MensagemTemplateDto;
type Campo = CampoMensagem;

/** Campo persistido => tipo de mensagem validado no domínio. A ordem define qual erro aparece primeiro. */
const CAMPO_KIND = {
  convocacaoTexto: "convocacao",
  respostaSimTexto: "respostaSimComLink",
  respostaSimSemAgendaTexto: "respostaSimSemAgenda",
  respostaNaoTexto: "respostaNao",
  permanenciaMantidaTexto: "permanenciaMantida",
  confirmaBloqueioTexto: "confirmaBloqueio",
} as const satisfies Record<Campo, MensagemTemplateKind>;

const CAMPOS = Object.keys(CAMPO_KIND) as Campo[];

/**
 * Modelo de um campo para a tela: variáveis aceitas, tamanho máximo do campo (menor nos preâmbulos de sufixo fixo), texto padrão (o
 * que a empresa troca), sufixo fixo e nota informativa.
 */
export type CampoModelo = { vars: string[]; max: number; padrao: string; sufixoFixo: string | null; nota: string | null };
export type MensagemModeloDto = {
  /** Teto geral (o da coluna); cada campo tem o seu em `campos[c].max`. */
  max: number;
  campos: Record<CampoMensagem, CampoModelo>;
  /** Textos fixos (não editáveis), só para exibição. */
  fixos: Partial<Record<"REFORMULE" | "REFORMULE_PERMANENCIA", string>>;
};

/** Padrão/sufixo de cada campo, das MESMAS constantes do envio real (nunca uma cópia do texto). */
const MODELO_CAMPO = {
  convocacaoTexto: { padrao: TEMPLATE_CONVOCACAO, sufixoFixo: null, nota: null },
  respostaSimTexto: {
    ...modeloResposta("RESPOSTA_SIM"),
    nota:
      "Obrigatório usar {link}: é por ele que o doador agenda. Usado só quando há link de agendamento configurado; sem isso, o doador recebe uma mensagem fixa sem link.",
  },
  respostaSimSemAgendaTexto: {
    ...modeloResposta("RESPOSTA_SIM_SEM_AGENDA"),
    nota:
      "Usado quando a agenda desta convocação não está mais disponível, mas a empresa tem uma página geral de agendamento " +
      "configurada ({link} leva a ela). Sem essa página configurada, o doador recebe sempre uma mensagem fixa, sem link.",
  },
  respostaNaoTexto: { ...modeloResposta("RESPOSTA_NAO"), nota: null },
  permanenciaMantidaTexto: { ...modeloResposta("PERMANENCIA_MANTIDA"), nota: null },
  confirmaBloqueioTexto: {
    ...modeloResposta("CONFIRMA_BLOQUEIO"),
    nota: "Mesmo texto para quem pediu para parar e para quem recusou continuar recebendo.",
  },
} as const satisfies Record<Campo, Omit<CampoModelo, "vars" | "max">>;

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
  // só valida o que veio no patch: texto legado já gravado (ex.: SIM sem {link}) não pode travar a edição dos outros campos
  for (const campo of CAMPOS.filter((c) => c in patch)) {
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

export function getMensagemModelo(): MensagemModeloDto {
  return {
    max: MENSAGEM_TEMPLATE_MAX,
    campos: porCampo((c) => ({
      vars: [...MENSAGEM_TEMPLATE_VARS[CAMPO_KIND[c]]],
      max: mensagemTemplateMax(CAMPO_KIND[c]),
      ...MODELO_CAMPO[c],
    })),
    fixos: { REFORMULE: textoResposta("REFORMULE"), REFORMULE_PERMANENCIA: textoResposta("REFORMULE_PERMANENCIA") },
  };
}
