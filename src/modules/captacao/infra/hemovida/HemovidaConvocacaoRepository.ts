/**
 * Persistência da convocação de doadores (Prisma + db() escopado pela empresa do contexto).
 * Ciclo do envio: PENDING -> SENDING (claim) -> SENT | PENDING (retry com backoff) | FAILED (esgotou) | CANCELED (contato bloqueado).
 * telefone e texto são apagados ao chegar em SENT, FAILED ou CANCELED (LGPD); lastError guarda só um código.
 * A mesma tabela guarda a convocação (tipo = CONVOCACAO) e as respostas automáticas (fatia do webhook): cooldown e teto por hora
 * filtram pelo tipo (FilaEnvio). O SENT que abre a conversa (cruza empresas) fica em convocacaoEnvioConversaPrisma.ts.
 */
import { Prisma } from "@prisma/client";
import { db } from "../../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../../platform/tenant/tenantContext.ts";
import { ESTADOS_CONVERSA, type EstadoConversa, type FilaEnvio, type TipoEnvio } from "../../domain/convocacaoConversa.ts";
import { ENVIO_STATUSES, type EnvioStatus } from "../../domain/hemovidaConvocacao.ts";
import type {
  ClaimOpts,
  ContadoresEnvio,
  ContadoresResposta,
  ConvocacaoDetalhe,
  ConvocacaoRepository,
  ConvocacaoResumo,
  EnvioReivindicado,
  LoteCriado,
  NovaConvocacao,
  NovoEnvio,
  Pagina,
} from "../../application/hemovidaConvocacaoPorts.ts";
import { CLEARED_CONTENT, marcarEnviadoAbrindoConversa } from "./convocacaoEnvioConversaPrisma.ts";

/** Envios que contam para o cooldown (FAILED/CANCELED não chegaram ao doador). */
const CONTA_COOLDOWN: EnvioStatus[] = ["PENDING", "SENDING", "SENT"];

/** Namespace do advisory lock (pg_advisory_xact_lock(int, int)) do criarLote por doador; o da conversa por telefone é 7302. */
const LOCK_CONVOCACAO_DOADOR = 7303;

/** Filtro Prisma do tipo de envio de cada fila. */
const TIPO_DA_FILA: Record<FilaEnvio, Prisma.HemovidaConvocacaoEnvioWhereInput["tipo"]> = {
  CONVOCACAO: "CONVOCACAO",
  RESPOSTA: { not: "CONVOCACAO" },
};

const convocacaoSelect = {
  id: true,
  tipoSanguineo: true,
  situacaoEstoque: true,
  quantidadeEstoque: true,
  modo: true,
  totalDestinatarios: true,
  createdAt: true,
  agenda: { select: { id: true, name: true } },
} as const;

function contadoresVazios(): ContadoresEnvio {
  return Object.fromEntries(ENVIO_STATUSES.map((s) => [s, 0])) as ContadoresEnvio;
}

function respostasVazias(): ContadoresResposta {
  return Object.fromEntries(ESTADOS_CONVERSA.map((s) => [s, 0])) as ContadoresResposta;
}

/** Contadores por status SÓ dos envios de CONVOCACAO (as respostas automáticas da conversa não são destinatários). */
async function contadoresPorConvocacao(ids: number[]): Promise<Map<number, ContadoresEnvio>> {
  const out = new Map(ids.map((id) => [id, contadoresVazios()]));
  if (ids.length === 0) return out;
  const groups = await db().hemovidaConvocacaoEnvio.groupBy({
    by: ["convocacaoId", "status"],
    where: { convocacaoId: { in: ids }, tipo: TIPO_DA_FILA.CONVOCACAO },
    _count: { _all: true },
  });
  for (const g of groups) {
    const c = out.get(g.convocacaoId);
    if (c && g.status in c) c[g.status as EnvioStatus] = g._count._all;
  }
  return out;
}

/** Contagem dos estados das conversas por convocação (só números: nada do que o doador escreveu nem o motivo do bloqueio). */
async function respostasPorConvocacao(ids: number[]): Promise<Map<number, ContadoresResposta>> {
  const out = new Map(ids.map((id) => [id, respostasVazias()]));
  if (ids.length === 0) return out;
  const groups = await db().hemovidaConvocacaoConversa.groupBy({
    by: ["convocacaoId", "estado"],
    where: { convocacaoId: { in: ids } },
    _count: { _all: true },
  });
  for (const g of groups) {
    const c = out.get(g.convocacaoId);
    if (c && g.estado in c) c[g.estado as EstadoConversa] = g._count._all;
  }
  return out;
}

export const hemovidaConvocacaoRepository: ConvocacaoRepository = {
  /**
   * Advisory lock por doador (empresa + registro) ANTES de reconferir o cooldown e gravar: duas requisições concorrentes para o mesmo
   * doador se serializam e a segunda, já com o lock, enxerga o envio commitado pela primeira (READ COMMITTED) e o descarta.
   * As chaves são adquiridas num único statement, distintas e em ordem crescente (lotes sobrepostos não fazem deadlock).
   */
  async criarLote(convocacao: NovaConvocacao, envios: readonly NovoEnvio[], cooldownDesde: Date): Promise<LoteCriado> {
    const empresaId = convocacao.empresaOperadoraId;
    const registros = [...new Set(envios.map((e) => e.registro))];
    return db().$transaction(async (tx) => {
      await tx.$executeRaw`/* tenant-ok: advisory lock por doador (empresa + registro), sem tabela */ SELECT pg_advisory_xact_lock(${LOCK_CONVOCACAO_DOADOR}::int, s.k) FROM (SELECT DISTINCT hashtext(${empresaId}::text || ':' || r) AS k FROM unnest(${registros}::text[]) AS r ORDER BY k) AS s`;
      const recentes = await tx.hemovidaConvocacaoEnvio.findMany({
        where: {
          empresaOperadoraId: empresaId,
          tipo: TIPO_DA_FILA.CONVOCACAO,
          registro: { in: registros },
          createdAt: { gte: cooldownDesde },
          status: { in: CONTA_COOLDOWN },
        },
        select: { registro: true },
        distinct: ["registro"],
      });
      const emCooldown = recentes.map((r) => r.registro);
      const bloqueados = new Set(emCooldown);
      const livres = envios.filter((e) => !bloqueados.has(e.registro));
      if (livres.length === 0) return { id: null, emCooldown };
      const created = await tx.hemovidaConvocacao.create({
        data: { ...convocacao, totalDestinatarios: livres.length },
        select: { id: true },
      });
      await tx.hemovidaConvocacaoEnvio.createMany({
        data: livres.map((e) => ({
          convocacaoId: created.id,
          empresaOperadoraId: convocacao.empresaOperadoraId,
          registro: e.registro,
          telefone: e.telefone,
          telefoneChave: e.telefoneChave,
          texto: e.texto,
        })),
      });
      return { id: created.id, emCooldown };
    });
  },

  async convocadosDesde(empresaId, desde) {
    const rows = await db().hemovidaConvocacaoEnvio.findMany({
      where: { empresaOperadoraId: empresaId, tipo: TIPO_DA_FILA.CONVOCACAO, createdAt: { gte: desde }, status: { in: CONTA_COOLDOWN } },
      select: { registro: true },
      distinct: ["registro"],
    });
    return new Set(rows.map((r) => r.registro));
  },

  async listar(empresaId, page, pageSize): Promise<Pagina<ConvocacaoResumo>> {
    const where = { empresaOperadoraId: empresaId };
    const [total, rows] = await Promise.all([
      db().hemovidaConvocacao.count({ where }),
      db().hemovidaConvocacao.findMany({
        where,
        select: convocacaoSelect,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: page * pageSize,
        take: pageSize,
      }),
    ]);
    const ids = rows.map((r) => r.id);
    const [contadores, respostas] = await Promise.all([contadoresPorConvocacao(ids), respostasPorConvocacao(ids)]);
    return {
      data: rows.map((r) => ({
        ...r,
        contadores: contadores.get(r.id) ?? contadoresVazios(),
        respostas: respostas.get(r.id) ?? respostasVazias(),
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 1,
    };
  },

  async detalhe(id, empresaId): Promise<ConvocacaoDetalhe | null> {
    const row = await db().hemovidaConvocacao.findFirst({
      where: { id, empresaOperadoraId: empresaId },
      select: {
        ...convocacaoSelect,
        template: true,
        envios: {
          select: {
            id: true,
            registro: true,
            tipo: true,
            status: true,
            attempts: true,
            lastError: true,
            sentAt: true,
            createdAt: true,
            conversaIniciada: { select: { estado: true } },
          },
          orderBy: { id: "asc" },
        },
      },
    });
    if (!row) return null;
    const contadores = contadoresVazios();
    const respostas = respostasVazias();
    const envios = row.envios.map(({ conversaIniciada, ...e }) => {
      const tipo = e.tipo as TipoEnvio;
      const conversaEstado = tipo === "CONVOCACAO" ? ((conversaIniciada?.estado as EstadoConversa | undefined) ?? null) : null;
      if (tipo === "CONVOCACAO" && e.status in contadores) contadores[e.status as EnvioStatus]++;
      if (conversaEstado && conversaEstado in respostas) respostas[conversaEstado]++;
      return { ...e, tipo, conversaEstado };
    });
    return { ...row, envios, contadores, respostas };
  },

  /**
   * Reivindica até `limit` envios de forma atômica (PENDING vencidos e SENDING presos com tentativas): `FOR UPDATE SKIP LOCKED` +
   * troca para SENDING no mesmo comando => duas instâncias nunca enviam a mesma mensagem. Só a empresa informada (UPDATE e subconsulta)
   * e só a fila pedida (CONVOCACAO ou respostas automáticas).
   */
  claim(empresaId, { now, staleBefore, limit, maxAttempts, fila }: ClaimOpts) {
    const doTipo = fila === "CONVOCACAO" ? Prisma.sql`"tipo" = 'CONVOCACAO'` : Prisma.sql`"tipo" <> 'CONVOCACAO'`;
    return db().$queryRaw<EnvioReivindicado[]>`
      UPDATE "hemovida_convocacao_envio" AS e
      SET "status" = 'SENDING', "attempts" = e."attempts" + 1, "updated_at" = ${now}
      WHERE e."empresa_operadora_id" = ${empresaId} AND e."id" IN (
        SELECT "id" FROM "hemovida_convocacao_envio"
        WHERE "empresa_operadora_id" = ${empresaId}
          AND ${doTipo}
          AND (("status" = 'PENDING' AND "next_attempt_at" <= ${now})
            OR ("status" = 'SENDING' AND "updated_at" < ${staleBefore} AND "attempts" < ${maxAttempts}))
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING e."id", e."registro", e."tipo", e."telefone", e."telefone_chave" AS "telefoneChave", e."texto", e."attempts"`;
  },

  countSentOrSendingSince(empresaId, since, fila) {
    return db().hemovidaConvocacaoEnvio.count({
      where: { empresaOperadoraId: empresaId, tipo: TIPO_DA_FILA[fila], OR: [{ status: "SENT", sentAt: { gte: since } }, { status: "SENDING" }] },
    });
  },

  async failExhaustedStale(empresaId, staleBefore, maxAttempts, now) {
    const { count } = await db().hemovidaConvocacaoEnvio.updateMany({
      where: { empresaOperadoraId: empresaId, status: "SENDING", updatedAt: { lt: staleBefore }, attempts: { gte: maxAttempts } },
      data: { status: "FAILED", lastError: "STALE_SENDING", ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  },

  /**
   * Condicionais (status SENDING): só quem reivindicou finaliza. O SENT abre a conversa (substituindo a aberta do mesmo telefone em
   * qualquer empresa) na mesma transação; a empresa é a do contexto do worker, explícita no filtro.
   */
  marcarEnviado(id, now) {
    return marcarEnviadoAbrindoConversa(currentEmpresaId(), id, now);
  },

  async marcarRetry(id, nextAttemptAt, erro, now) {
    await db().hemovidaConvocacaoEnvio.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "PENDING", nextAttemptAt, lastError: erro, updatedAt: now },
    });
  },

  async marcarFalha(id, erro, now) {
    await db().hemovidaConvocacaoEnvio.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "FAILED", lastError: erro, ...CLEARED_CONTENT, updatedAt: now },
    });
  },

  async marcarCancelado(id, erro, now) {
    await db().hemovidaConvocacaoEnvio.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "CANCELED", lastError: erro, ...CLEARED_CONTENT, updatedAt: now },
    });
  },
};
