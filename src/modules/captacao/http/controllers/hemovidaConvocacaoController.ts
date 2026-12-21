/**
 * HTTP da convocação de doadores por WhatsApp (estoque crítico). Fino: valida (zod `.strict()`), chama o caso de uso / repositório
 * e responde. O POST só enfileira (202); o envio é do convocacaoWorker. O corpo NUNCA traz telefone: só `registro`.
 */
import type { Context } from "hono";
import { z } from "zod";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { parseId } from "../../../../platform/http/params.ts";
import { isWhatsAppEnabled } from "../../../../platform/whatsapp/whatsapp.ts";
import { captacaoSetting } from "../../application/captacaoConfig.ts";
import { notFound, parseOrThrow, readJson, withCaptacaoErrors } from "../../application/captacaoErrors.ts";
import { createConvocar, type ConvocarInput, type ConvocarResult } from "../../application/hemovidaConvocacao.ts";
import type { ConvocacaoRepository } from "../../application/hemovidaConvocacaoPorts.ts";
import { BLOOD_TYPES } from "../../domain/captacaoCampanha.ts";
import { CONVOCACAO_MODOS, MAX_DESTINATARIOS } from "../../domain/hemovidaConvocacao.ts";
import { hemovidaConvocacaoRepository } from "../../infra/hemovida/HemovidaConvocacaoRepository.ts";
import { hemocentroNomeReader } from "../../infra/hemovida/hemocentroNome.ts";
import { queryEstoque } from "../../infra/hemovida/estoqueQuery.ts";
import { convocaveisReader, frescorEspelho } from "../../infra/hemovida/hemovidaDoadoresCompose.ts";

const PAGE_SIZE_MAX = 100;

export const convocarSchema = z
  .object({
    tipoSanguineo: z.enum(BLOOD_TYPES),
    modo: z.enum(CONVOCACAO_MODOS),
    registros: z
      .array(z.string().trim().regex(/^[A-Za-z0-9-]{1,32}$/, "Registro inválido"))
      .min(1)
      .max(MAX_DESTINATARIOS)
      .optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.modo === "SELECIONADOS" && !b.registros) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["registros"], message: "Informe os doadores selecionados" });
    }
    if (b.modo === "TODOS" && b.registros) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["registros"], message: "Não informe registros no modo TODOS" });
    }
  });

const listQuerySchema = z
  .object({
    page: z.coerce.number().int().min(0).max(100_000).default(0),
    pageSize: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).default(20),
  })
  .strict();

function authOf(c: Context): AuthContext {
  const auth = c.get("auth") as AuthContext;
  if (auth.empresaId == null) throw new Error("empresaId ausente no contexto de auth");
  return auth;
}

export function createHemovidaConvocacaoController(deps: {
  convocar: (input: ConvocarInput) => Promise<ConvocarResult>;
  repo: ConvocacaoRepository;
}) {
  return {
    convocar: withCaptacaoErrors(async (c) => {
      const auth = authOf(c);
      const body = parseOrThrow(convocarSchema, await readJson(c));
      const result = await deps.convocar({
        empresaId: auth.empresaId!,
        // No barramento o id é externo (sem linha em users): não vai para a FK.
        userId: auth.source === "local" ? auth.userId : null,
        tipoSanguineo: body.tipoSanguineo,
        modo: body.modo,
        registros: body.registros,
      });
      return c.json(result, 202);
    }),

    listar: withCaptacaoErrors(async (c) => {
      const { page, pageSize } = parseOrThrow(listQuerySchema, c.req.query());
      return c.json(await deps.repo.listar(authOf(c).empresaId!, page, pageSize));
    }),

    detalhe: withCaptacaoErrors(async (c) => {
      const id = parseId(c.req.param("id"));
      if (id === null) throw notFound("Convocação não encontrada");
      const detalhe = await deps.repo.detalhe(id, authOf(c).empresaId!);
      if (!detalhe) throw notFound("Convocação não encontrada");
      return c.json(detalhe);
    }),
  };
}

/** Composição com os adapters reais. */
export const HemovidaConvocacaoController = createHemovidaConvocacaoController({
  repo: hemovidaConvocacaoRepository,
  convocar: createConvocar({
    estoque: { ler: (empresaId) => queryEstoque(empresaId, true) },
    doadores: convocaveisReader,
    espelho: frescorEspelho,
    hemocentro: hemocentroNomeReader,
    repo: hemovidaConvocacaoRepository,
    clock: { now: () => new Date() },
    cooldownDias: () => captacaoSetting("convocacaoCooldownDias"),
    whatsappHabilitado: isWhatsAppEnabled,
    demo: () => process.env.HEMOVIDA_DEMO === "1",
  }),
});
