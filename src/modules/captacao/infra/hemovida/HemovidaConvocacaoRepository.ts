/**
 * Persistência da convocação de doadores (Prisma + db() escopado pela empresa do contexto).
 * Ciclo do envio: PENDING -> SENDING (claim) -> SENT | PENDING (retry com backoff) | FAILED (esgotou).
 * telefone e texto são apagados ao chegar em SENT ou FAILED (LGPD); lastError guarda só um código.
 */
import { db } from "../../../../platform/db/prisma.ts";
import { ENVIO_STATUSES, type EnvioStatus } from "../../domain/hemovidaConvocacao.ts";
import type {
  ClaimOpts,
  ContadoresEnvio,
  ConvocacaoDetalhe,
  ConvocacaoRepository,
  ConvocacaoResumo,
  EnvioReivindicado,
  NovaConvocacao,
  NovoEnvio,
  Pagina,
} from "../../application/hemovidaConvocacaoPorts.ts";

const CLEARED_CONTENT = { telefone: null, texto: null } as const;
/** Envios que contam para o cooldown (FAILED não chegou ao doador). */
const CONTA_COOLDOWN: EnvioStatus[] = ["PENDING", "SENDING", "SENT"];

const convocacaoSelect = {
  id: true,
  tipoSanguineo: true,
  situacaoEstoque: true,
  quantidadeEstoque: true,
  modo: true,
  totalDestinatarios: true,
  createdAt: true,
} as const;

function contadoresVazios(): ContadoresEnvio {
  return Object.fromEntries(ENVIO_STATUSES.map((s) => [s, 0])) as ContadoresEnvio;
}

async function contadoresPorConvocacao(ids: number[]): Promise<Map<number, ContadoresEnvio>> {
  const out = new Map(ids.map((id) => [id, contadoresVazios()]));
  if (ids.length === 0) return out;
  const groups = await db().hemovidaConvocacaoEnvio.groupBy({
    by: ["convocacaoId", "status"],
    where: { convocacaoId: { in: ids } },
    _count: { _all: true },
  });
  for (const g of groups) {
    const c = out.get(g.convocacaoId);
    if (c && g.status in c) c[g.status as EnvioStatus] = g._count._all;
  }
  return out;
}

export const hemovidaConvocacaoRepository: ConvocacaoRepository = {
  async criarLote(convocacao: NovaConvocacao, envios: readonly NovoEnvio[]) {
    return db().$transaction(async (tx) => {
      const created = await tx.hemovidaConvocacao.create({
        data: { ...convocacao, totalDestinatarios: envios.length },
        select: { id: true },
      });
      await tx.hemovidaConvocacaoEnvio.createMany({
        data: envios.map((e) => ({
          convocacaoId: created.id,
          empresaOperadoraId: convocacao.empresaOperadoraId,
          registro: e.registro,
          telefone: e.telefone,
          texto: e.texto,
        })),
      });
      return created;
    });
  },

  async convocadosDesde(empresaId, desde) {
    const rows = await db().hemovidaConvocacaoEnvio.findMany({
      where: { empresaOperadoraId: empresaId, createdAt: { gte: desde }, status: { in: CONTA_COOLDOWN } },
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
    const contadores = await contadoresPorConvocacao(rows.map((r) => r.id));
    return {
      data: rows.map((r) => ({ ...r, contadores: contadores.get(r.id) ?? contadoresVazios() })),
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
          select: { id: true, registro: true, status: true, attempts: true, lastError: true, sentAt: true, createdAt: true },
          orderBy: { id: "asc" },
        },
      },
    });
    if (!row) return null;
    const contadores = contadoresVazios();
    for (const e of row.envios) if (e.status in contadores) contadores[e.status as EnvioStatus]++;
    return { ...row, contadores };
  },

  /**
   * Reivindica até `limit` envios de forma atômica (PENDING vencidos e SENDING presos com tentativas): `FOR UPDATE SKIP LOCKED` +
   * troca para SENDING no mesmo comando => duas instâncias nunca enviam a mesma mensagem. Só a empresa informada (UPDATE e subconsulta).
   */
  claim(empresaId, { now, staleBefore, limit, maxAttempts }: ClaimOpts) {
    return db().$queryRaw<EnvioReivindicado[]>`
      UPDATE "hemovida_convocacao_envio" AS e
      SET "status" = 'SENDING', "attempts" = e."attempts" + 1, "updated_at" = ${now}
      WHERE e."empresa_operadora_id" = ${empresaId} AND e."id" IN (
        SELECT "id" FROM "hemovida_convocacao_envio"
        WHERE "empresa_operadora_id" = ${empresaId}
          AND (("status" = 'PENDING' AND "next_attempt_at" <= ${now})
            OR ("status" = 'SENDING' AND "updated_at" < ${staleBefore} AND "attempts" < ${maxAttempts}))
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING e."id", e."registro", e."telefone", e."texto", e."attempts"`;
  },

  countSentOrSendingSince(empresaId, since) {
    return db().hemovidaConvocacaoEnvio.count({
      where: { empresaOperadoraId: empresaId, OR: [{ status: "SENT", sentAt: { gte: since } }, { status: "SENDING" }] },
    });
  },

  async failExhaustedStale(empresaId, staleBefore, maxAttempts, now) {
    const { count } = await db().hemovidaConvocacaoEnvio.updateMany({
      where: { empresaOperadoraId: empresaId, status: "SENDING", updatedAt: { lt: staleBefore }, attempts: { gte: maxAttempts } },
      data: { status: "FAILED", lastError: "STALE_SENDING", ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  },

  /** Condicionais (status SENDING): só quem reivindicou finaliza. */
  async marcarEnviado(id, now) {
    await db().hemovidaConvocacaoEnvio.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "SENT", sentAt: now, lastError: null, ...CLEARED_CONTENT, updatedAt: now },
    });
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
};
