/**
 * HTTP da tela de doadores do Hemovida e do estoque. Fino: lê/valida a query, chama os casos de uso (espelho no Postgres) e responde.
 * A lista NUNCA consulta o legado no request: vem do espelho; `atualizar=1` é aceito por compatibilidade e ignorado (o sync manual é
 * POST /doadores/sync, que responde 202 e roda em segundo plano).
 */
import type { Context } from "hono";
import { z } from "zod";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { createRateLimiter, type RateLimiter } from "../../../../platform/http/rateLimit.ts";
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import type { HemovidaSituacao, TelefoneStatus } from "../../domain/hemovida.ts";
import { BLOOD_TYPES } from "../../domain/captacaoCampanha.ts";
import {
  upsertAjusteTelefone,
  deleteAjusteTelefone,
  upsertContato,
  deleteContato,
} from "../../infra/hemovida/hemovidaAjustes.ts";
import { withCaptacaoErrors, readJson, parseOrThrow, notFound, CaptacaoError } from "../../application/captacaoErrors.ts";
import { listEstoqueParams, updateEstoqueParam } from "../../application/estoqueParamsAdmin.ts";
import { getMensagemTemplate, updateMensagemTemplate } from "../../application/hemovidaMensagemTemplate.ts";
import { contarDoadores, filtrarDoadores, paginar, type FiltrosDoadores } from "../../application/hemovidaDoadoresConsulta.ts";
import type { SincronizarDoadores, StatusSync } from "../../application/hemovidaDoadoresSync.ts";
import type { EnviarConvite, ListarDoadores } from "../../application/hemovidaDonors.ts";
import type { PreviaConvocacao } from "../../application/hemovidaConvocacao.ts";
import { queryEstoque } from "../../infra/hemovida/estoqueQuery.ts";
import { agregarPorTipo, parseSituacao } from "../../domain/estoque.ts";
import { parseId } from "../../../../platform/http/params.ts";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";
import { enviarConvite, listarDoadores, previaConvocacao, sincronizarDoadores, statusSync } from "../../infra/hemovida/hemovidaDoadoresCompose.ts";

function authOf(c: Context): AuthContext {
  const auth = c.get("auth") as AuthContext;
  if (auth.empresaId == null) throw new Error("empresaId ausente no contexto de auth");
  return auth;
}

const empresaId = (c: Context): number => authOf(c).empresaId!;

const SITUACOES: readonly HemovidaSituacao[] = ["INTERVALO CUMPRIDO", "PROXIMO DO RETORNO", "AGUARDANDO INTERVALO"];
const TEL_STATUS: readonly TelefoneStatus[] = ["ok", "corrigido", "fixo", "invalido", "manual"];

/** Filtros da lista a partir da query (valor desconhecido é ignorado, como antes: nunca 400 por filtro). */
export function filtrosDaQuery(c: Context): FiltrosDoadores {
  const q = (k: string) => c.req.query(k) ?? "";
  const situacao = q("situacao") as HemovidaSituacao;
  const telStatus = q("telStatus") as TelefoneStatus;
  const telGroup = q("telGroup");
  const tiposRaw = q("tipo").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const tipos = [...new Set(tiposRaw.filter((t) => (BLOOD_TYPES as readonly string[]).includes(t)))];
  const search = q("search").toLowerCase().trim();
  const ddd = q("ddd").replace(/\D/g, "").slice(0, 2);
  return {
    ...(SITUACOES.includes(situacao) ? { situacao } : {}),
    ...(TEL_STATUS.includes(telStatus) ? { telStatus } : {}),
    ...(telGroup === "prontos" || telGroup === "ajuste" ? { telGroup } : {}),
    ...(tipos.length > 0 ? { tipos } : {}),
    ...(search ? { search } : {}),
    ...(q("hideContacted") === "1" ? { hideContacted: true } : {}),
    ...(q("onlyContacted") === "1" ? { onlyContacted: true } : {}),
    ...(q("rhNeg") === "1" ? { rhNeg: true } : {}),
    ...(ddd ? { ddd } : {}),
  };
}

/** 429 com Retry-After (segundos, mínimo 1). */
function cooldown(c: Context, segundos: number, disponivelEm?: Date): CaptacaoError {
  const retryAfterSeconds = Math.max(1, segundos);
  c.header("Retry-After", String(retryAfterSeconds));
  return new CaptacaoError(429, "SYNC_COOLDOWN", "Aguarde para pedir outra atualização da base de doadores", undefined, {
    retryAfterSeconds,
    ...(disponivelEm ? { disponivelEm: disponivelEm.toISOString() } : {}),
  });
}

/** Texto que o Excel/Sheets interpretaria como fórmula (CSV injection). */
const CSV_FORMULA = /^[=+\-@\t\r]/;

/**
 * Célula do CSV exportado: sempre entre aspas, aspas internas duplicadas e texto iniciado por = + - @ TAB CR prefixado com `'`
 * (não executa como fórmula). Número (ex.: dias negativos) não é texto do legado e vai sem prefixo; null/undefined => vazio.
 */
export function csvCell(v: string | number | null | undefined): string {
  if (v == null) return '""';
  const s = typeof v === "number" ? String(v) : CSV_FORMULA.test(v) ? `'${v}` : v;
  return `"${s.replace(/"/g, '""')}"`;
}

const contagemQuerySchema = z.object({ tipoSanguineo: z.enum(BLOOD_TYPES) }).strict();

export type HemovidaControllerDeps = {
  listar: ListarDoadores;
  status: StatusSync;
  sync: SincronizarDoadores;
  previa: (input: { empresaId: number; tipoSanguineo: string }) => Promise<PreviaConvocacao>;
  /** Segundo freio do sync manual, por usuário e por réplica (o cooldown que vale entre réplicas é o do banco). */
  syncLimiter: RateLimiter;
  enviarConvite: EnviarConvite;
  /** Freio do convite individual, por usuário (evita clique repetido/automação acidental). */
  conviteLimiter: RateLimiter;
};

const conviteBodySchema = z.object({ mensagem: z.string().trim().min(1).max(4096) }).strict();

/** Handlers que dependem do espelho (lista, contagem, status/sync). */
export function createHemovidaDoadoresController(deps: HemovidaControllerDeps) {
  return {
    listDonors: withCaptacaoErrors(async (c) => {
      const page = Math.max(0, parseInt(c.req.query("page") ?? "0", 10) || 0);
      const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query("pageSize") ?? "50", 10) || 50));
      // contagens=0: só a página filtrada (pré-filtro no banco); padrão 1 mantém os contadores do topo (base inteira da empresa).
      const comContagens = c.req.query("contagens") !== "0";
      const filtros = filtrosDaQuery(c);
      const id = empresaId(c);
      const [doadores, sync] = await Promise.all([
        comContagens ? deps.listar(id) : deps.listar(id, filtros),
        deps.status.status(),
      ]);
      const counts = comContagens ? contarDoadores(doadores) : null;
      const filtrados = comContagens ? filtrarDoadores(doadores, filtros) : doadores;
      return c.json({ ...paginar(filtrados, page, pageSize), counts, sync });
    }),

    /** Contagem do diálogo de convocação numa chamada: por tipo compatível + total (mesma seleção do envio). */
    contagem: withCaptacaoErrors(async (c) => {
      const { tipoSanguineo } = parseOrThrow(contagemQuerySchema, c.req.query());
      const [previa, sync] = await Promise.all([deps.previa({ empresaId: empresaId(c), tipoSanguineo }), deps.status.status()]);
      return c.json({ ...previa, sync });
    }),

    syncStatus: withCaptacaoErrors(async (c) => c.json(await deps.status.status())),

    /** Convite individual pela Evolution (telefone sempre do espelho; nunca o que vier do corpo). 429 no freio por usuário. */
    enviarConvite: withCaptacaoErrors(async (c) => {
      const auth = authOf(c);
      const hit = deps.conviteLimiter.hit(`${auth.source}:${auth.userId}`);
      if (hit.allowed === false) throw cooldown(c, hit.retryAfterSeconds);
      const { mensagem } = parseOrThrow(conviteBodySchema, await readJson(c));
      const registro = c.req.param("id");
      await deps.enviarConvite(empresaId(c), registro, mensagem);
      return c.json({ ok: true });
    }),

    /** Força um sync: 202 em andamento; 409 se já há rodada; 429 (Retry-After) no cooldown manual (banco) ou no limiter por usuário. */
    syncForcar: withCaptacaoErrors(async (c) => {
      const auth = authOf(c);
      const chave = `${auth.source}:${auth.userId}`;
      const hit = deps.syncLimiter.hit(chave);
      if (hit.allowed === false) throw cooldown(c, hit.retryAfterSeconds);
      const inicio = await deps.sync.iniciar({
        origem: "MANUAL",
        // No barramento o id é externo (sem linha em users): não vai para a FK.
        userId: auth.source === "local" ? auth.userId : null,
        empresaId: auth.empresaId,
      });
      if (inicio.iniciado === false) {
        if (inicio.motivo === "EM_ANDAMENTO") {
          throw new CaptacaoError(409, "SYNC_EM_ANDAMENTO", "Já há uma atualização da base de doadores em andamento");
        }
        throw cooldown(c, Math.ceil((inicio.disponivelEm.getTime() - Date.now()) / 1000), inicio.disponivelEm);
      }
      // Fora do request: o resultado fica no status (GET /doadores/sync). Falha inesperada só como código.
      void inicio.executar().catch((err) => console.error(`[hemovidaSync] falha no sync manual: ${safeErrorCode(err)}`));
      return c.json({ execucaoId: String(inicio.execucaoId), emAndamento: true }, 202);
    }),

    exportCsv: withCaptacaoErrors(async (c) => {
      const donors = await deps.listar(empresaId(c));
      const header = "registro;nome;tipo;doacoes;ultimaDoacao;proximaDoacao;dias;situacao;telefone;status;contatado\r\n";
      const rows = donors.map((d) =>
        [
          d.registro, d.nome, d.tipoSanguineo, d.doacoes,
          d.ultimaDoacao, d.proximaDoacao, d.diasParaRetorno,
          d.situacao, d.telefoneFormatado, d.telefoneStatus, d.contatado ? 'sim' : 'nao',
        ].map(csvCell).join(";")
      ).join("\r\n");
      const bom = "\uFEFF";
      return new Response(bom + header + rows, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="doadores.csv"`,
          // Dado pessoal: o download não fica em cache de navegador/proxy.
          "Cache-Control": "no-store",
        },
      });
    }),
  };
}

/** decimal(10,2): até 8 dígitos inteiros e no máximo 2 casas (mais casas => 400, nunca arredondamento silencioso). */
const decimalParam = z
  .number()
  .finite()
  .min(0)
  .max(99999999.99)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-9, { message: "Máximo de 2 casas decimais" });

/**
 * PATCH parcial de hemovida_estoque_param: só campos editáveis (id/grupo/fator são imutáveis => `strict` rejeita),
 * ao menos um campo. O resultado mesclado precisa respeitar a ordem das faixas (validateParamOrder, no service).
 */
const paramPatchSchema = z
  .object({
    estoque_min: z.number().int().min(0).max(32767),
    estoque_emergencia: decimalParam,
    estoque_critico_min: decimalParam,
    estoque_critico_max: decimalParam,
    estoque_alerta_min: decimalParam,
    estoque_alerta_max: decimalParam,
    estoque_ideal: decimalParam,
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: "Informe ao menos um campo" });

/**
 * PATCH parcial dos textos de WhatsApp (domain/hemovidaMensagemTemplate.ts): string vazia/espaço => volta ao padrão do código
 * (normalizado para null no use case), ao menos um campo.
 */
const mensagemTemplatePatchSchema = z
  .object({ convocacaoTexto: z.string().max(1000).nullable(), respostaSimTexto: z.string().max(1000).nullable() })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: "Informe ao menos um campo" });

/** Handlers sem dependência do espelho (ajustes/contatos e estoque). */
const hemovidaBaseController = {
  updatePhone: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    const body = await readJson(c) as { numero?: unknown };
    const numero = String(body.numero ?? '').trim();
    if (!numero) return c.json({ error: "numero obrigatório" }, 400);
    await upsertAjusteTelefone(registro, empresaId(c), numero);
    return c.json({ ok: true });
  }),

  deletePhone: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    await deleteAjusteTelefone(registro, empresaId(c));
    return c.json({ ok: true });
  }),

  markContacted: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    await upsertContato(registro, empresaId(c));
    return c.json({ ok: true });
  }),

  unmarkContacted: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    await deleteContato(registro, empresaId(c));
    return c.json({ ok: true });
  }),

  getEstoque: withCaptacaoErrors(async (c) => {
    const force = c.req.query("atualizar") === "1";
    const itens = agregarPorTipo(await queryEstoque(empresaId(c), force));
    const total = itens.reduce((s, i) => s + i.quantidade, 0);
    const atualizadoEm = itens.reduce<string | null>((acc, i) => {
      if (!i.updatedAt) return acc;
      if (!acc) return i.updatedAt;
      return i.updatedAt > acc ? i.updatedAt : acc;
    }, null) ?? new Date().toISOString();
    return c.json({ itens, total, atualizadoEm });
  }),

  getEstoqueCriticos: withCaptacaoErrors(async (c) => {
    // Usa cache (sem force) — leve o suficiente para o badge do nav (polling a cada 5 min)
    const itens = agregarPorTipo(await queryEstoque(empresaId(c)));
    const criticos = itens.filter((i) => {
      const s = parseSituacao(i.situacao);
      return s === "EMERGENCIA" || s === "CRITICO";
    });
    return c.json({
      count: criticos.length,
      itens: criticos.map((i) => ({ tipoSanguineo: i.tipoSanguineo, situacao: i.situacao, quantidade: i.quantidade })),
    });
  }),

  getParams: withCaptacaoErrors(async (c) => {
    return c.json(await listEstoqueParams(empresaId(c)));
  }),

  /** Faixas da PRÓPRIA empresa (db() escopado + filtro explícito): id de outra empresa responde 404, como inexistente. */
  patchParam: withCaptacaoErrors(async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) throw notFound("Parâmetro não encontrado");
    const patch = parseOrThrow(paramPatchSchema, await readJson(c));
    return c.json(await updateEstoqueParam(empresaId(c), id, patch, { userId: getOperatorId(c), now: new Date() }));
  }),

  getMensagemTemplate: withCaptacaoErrors(async (c) => {
    return c.json(await getMensagemTemplate(empresaId(c)));
  }),

  patchMensagemTemplate: withCaptacaoErrors(async (c) => {
    const patch = parseOrThrow(mensagemTemplatePatchSchema, await readJson(c));
    return c.json(await updateMensagemTemplate(empresaId(c), patch, { userId: getOperatorId(c), now: new Date() }));
  }),
};

/** Sync manual: até 3 pedidos por usuário a cada 5 min nesta réplica (o cooldown entre réplicas é o do banco). */
const SYNC_LIMITER_JANELA_MS = 5 * 60_000;
/** Convite individual: até 20 por usuário a cada 5 min nesta réplica (clique manual, não disparo em massa). */
const CONVITE_LIMITER_JANELA_MS = 5 * 60_000;

/** Composição com os adapters reais. */
export const HemovidaController = {
  ...hemovidaBaseController,
  ...createHemovidaDoadoresController({
    listar: listarDoadores,
    status: statusSync,
    sync: sincronizarDoadores,
    previa: previaConvocacao,
    syncLimiter: createRateLimiter({ windowMs: SYNC_LIMITER_JANELA_MS, max: 3 }),
    enviarConvite,
    conviteLimiter: createRateLimiter({ windowMs: CONVITE_LIMITER_JANELA_MS, max: 20 }),
  }),
};
