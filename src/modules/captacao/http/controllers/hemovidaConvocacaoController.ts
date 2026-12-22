/**
 * HTTP da convocação de doadores por WhatsApp (estoque crítico). Fino: valida (zod `.strict()`), chama o caso de uso / repositório
 * e responde. O POST só enfileira (202); o envio é do convocacaoWorker. O corpo NUNCA traz telefone: só `registro`.
 * Privilégio mínimo do POST: a rota aceita disparar OU gerir agendamentos; aqui, só `captacao.chamadas.disparar` convoca em massa.
 * Quem só gere agendamentos (tela de doadores) alcança apenas o convite individual (`individual: true`, 1 registro).
 */
import type { Context } from "hono";
import { z } from "zod";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { hasPermission } from "../../../../platform/auth/requirePermission.ts";
import { parseId } from "../../../../platform/http/params.ts";
import { createRateLimiter, tooManyRequests, type RateLimiter } from "../../../../platform/http/rateLimit.ts";
import { CaptacaoError, notFound, parseOrThrow, readJson, withCaptacaoErrors } from "../../application/captacaoErrors.ts";
import type { AgendaConvocacao, AgendaConvocavel } from "../../application/convocacaoAgenda.ts";
import type { ConvocarInput, ConvocarResult } from "../../application/hemovidaConvocacao.ts";
import type { ConvocacaoRepository } from "../../application/hemovidaConvocacaoPorts.ts";
import { BLOOD_TYPES } from "../../domain/captacaoCampanha.ts";
import { CAPTACAO_PERMISSION as P } from "../../domain/permissions.ts";
import { CONVOCACAO_MODOS, MAX_DESTINATARIOS } from "../../domain/hemovidaConvocacao.ts";
import { hemovidaConvocacaoRepository } from "../../infra/hemovida/HemovidaConvocacaoRepository.ts";
import { convocarReal } from "../../infra/hemovida/convocacaoReal.ts";
import { agendaConvocavel } from "../../infra/hemovida/agendaConvocacaoPrisma.ts";

const PAGE_SIZE_MAX = 100;
/** Teto do INTEGER do Postgres (id fora disso vira 400, não erro do banco). */
const INT4_MAX = 2_147_483_647;
/** Convite individual: no máximo 20 por usuário a cada 5 minutos (mesmo freio do antigo POST de convite). */
export const CONVITE_LIMITER_JANELA_MS = 5 * 60_000;
export const CONVITE_LIMITER_MAX = 20;

export const convocarSchema = z
  .object({
    tipoSanguineo: z.enum(BLOOD_TYPES),
    modo: z.enum(CONVOCACAO_MODOS),
    registros: z
      .array(z.string().trim().regex(/^[A-Za-z0-9-]{1,32}$/, "Registro inválido"))
      .min(1)
      .max(MAX_DESTINATARIOS)
      .optional(),
    /** Agenda do link da resposta SIM (obrigatória; o caso de uso confere se é convocável na empresa do token). */
    agendaId: z.number().int().positive().max(INT4_MAX),
    /** Convite individual (tela de doadores): só SELECIONADOS com exatamente 1 registro. */
    individual: z.literal(true).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.modo === "SELECIONADOS" && !b.registros) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["registros"], message: "Informe os doadores selecionados" });
    }
    if (b.modo === "TODOS" && b.registros) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["registros"], message: "Não informe registros no modo TODOS" });
    }
    if (b.individual && !(b.modo === "SELECIONADOS" && b.registros?.length === 1)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["individual"], message: "O convite individual exige exatamente um doador selecionado" });
    }
  });

const listQuerySchema = z
  .object({
    page: z.coerce.number().int().min(0).max(100_000).default(0),
    pageSize: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).default(20),
  })
  .strict();

/** Item da lista de agendas do diálogo (whitelist). */
function toAgendaItem(a: AgendaConvocacao) {
  return { id: a.id, slug: a.slug, name: a.name, unidade: a.unidade, campanha: a.campanha ? { nome: a.campanha.nome } : null };
}

function authOf(c: Context): AuthContext {
  const auth = c.get("auth") as AuthContext;
  if (auth.empresaId == null) throw new Error("empresaId ausente no contexto de auth");
  return auth;
}

export function createHemovidaConvocacaoController(deps: {
  convocar: (input: ConvocarInput) => Promise<ConvocarResult>;
  repo: ConvocacaoRepository;
  agendas: Pick<AgendaConvocavel, "listar">;
  /**
   * Freio do convite individual por usuário (por réplica): o cooldown por doador e o teto por hora do worker não limitam quantos
   * doadores DIFERENTES um operador convida em pouco tempo. A convocação em massa não passa por aqui (tem as próprias travas).
   */
  conviteLimiter: RateLimiter;
}) {
  return {
    convocar: withCaptacaoErrors(async (c) => {
      const auth = authOf(c);
      const body = parseOrThrow(convocarSchema, await readJson(c));
      const individual = body.individual === true;
      if (!individual && !(await hasPermission(c, P.CHAMADAS_DISPARAR))) {
        throw new CaptacaoError(403, "FORBIDDEN", "Sem permissão para convocar doadores em massa");
      }
      if (individual) {
        const hit = deps.conviteLimiter.hit(`${auth.source}:${auth.userId}`);
        if (hit.allowed === false) return tooManyRequests(c, hit.retryAfterSeconds);
      }
      const result = await deps.convocar({
        empresaId: auth.empresaId!,
        // No barramento o id é externo (sem linha em users): não vai para a FK.
        userId: auth.source === "local" ? auth.userId : null,
        tipoSanguineo: body.tipoSanguineo,
        modo: body.modo,
        registros: body.registros,
        agendaId: body.agendaId,
        individual,
      });
      return c.json(result, 202);
    }),

    /** Agendas convocáveis agora (select do diálogo de convocação), da empresa do token. */
    agendas: withCaptacaoErrors(async (c) => {
      const agendas = await deps.agendas.listar(authOf(c).empresaId!);
      return c.json({ data: agendas.map(toAgendaItem) });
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
  convocar: convocarReal,
  agendas: agendaConvocavel,
  conviteLimiter: createRateLimiter({ windowMs: CONVITE_LIMITER_JANELA_MS, max: CONVITE_LIMITER_MAX }),
});
