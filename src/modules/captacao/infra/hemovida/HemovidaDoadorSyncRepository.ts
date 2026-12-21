/**
 * Estado (linha única id = 1) e log das rodadas do sync do espelho de doadores (tabelas GLOBAIS).
 * O lease é um UPDATE condicional atômico (no espírito do `claim` do outbox da convocação): duas réplicas nunca rodam juntas, e um
 * lease vencido (processo morto) é assumido pela próxima. Nada de lock de sessão: com o pool do Prisma, lock/unlock podem cair em
 * conexões diferentes.
 */
import { db } from "../../../../platform/db/prisma.ts";
import type { FimExecucao, PedidoLease, SyncEstado, SyncEstadoRepository, SyncStatusFinal } from "../../application/hemovidaDoadoresPorts.ts";

const ESTADO_ID = 1;

const STATUS_FINAIS: readonly string[] = ["SUCESSO", "FALHA", "ABORTADO"];

export const hemovidaDoadorSyncRepository: SyncEstadoRepository = {
  adquirirLease(p: PedidoLease) {
    const manualEm = p.origem === "MANUAL" ? p.agora : null;
    return db().$transaction(async (tx) => {
      const concedido = await tx.$queryRaw<{ id: number }[]>`
        UPDATE "hemovida_doador_sync_estado"
        SET "lease_ate" = ${p.leaseAte}, "ultima_tentativa_em" = ${p.agora}, "updated_at" = ${p.agora},
            "ultimo_sync_manual_em" = COALESCE(${manualEm}::timestamptz, "ultimo_sync_manual_em")
        WHERE "id" = ${ESTADO_ID}
          AND ("lease_ate" IS NULL OR "lease_ate" <= ${p.agora})
          AND (${p.manualAntesDe ?? null}::timestamptz IS NULL OR "ultimo_sync_manual_em" IS NULL
               OR "ultimo_sync_manual_em" <= ${p.manualAntesDe ?? null}::timestamptz)
        RETURNING "id"`;
      if (concedido.length === 0) return null;
      // Rodada anterior que morreu sem finalizar (lease vencido): fecha o log dela.
      await tx.hemovidaDoadorSyncExecucao.updateMany({
        where: { status: "EM_ANDAMENTO" },
        data: { status: "ABORTADO", erroCodigo: "LEASE_EXPIRADO", finalizadoEm: p.agora },
      });
      const exec = await tx.hemovidaDoadorSyncExecucao.create({
        data: {
          origem: p.origem,
          status: "EM_ANDAMENTO",
          solicitadoPorUserId: p.userId ?? null,
          solicitadoPorEmpresaId: p.empresaId ?? null,
          iniciadoEm: p.agora,
        },
        select: { id: true },
      });
      await tx.hemovidaDoadorSyncEstado.update({ where: { id: ESTADO_ID }, data: { execucaoAtualId: exec.id } });
      return { execucaoId: exec.id };
    });
  },

  async finalizar(execucaoId: bigint, fim: FimExecucao) {
    const sucesso = fim.status === "SUCESSO";
    const c = fim.contadores;
    await db().$transaction([
      db().hemovidaDoadorSyncExecucao.updateMany({
        where: { id: execucaoId, status: "EM_ANDAMENTO" },
        data: {
          status: fim.status,
          finalizadoEm: fim.agora,
          duracaoMs: fim.duracaoMs,
          lidosOrigem: c.lidosOrigem ?? 0,
          unicos: c.unicos ?? 0,
          inseridos: c.inseridos ?? 0,
          atualizados: c.atualizados ?? 0,
          removidos: c.removidos ?? 0,
          inalterados: c.inalterados ?? 0,
          erroCodigo: fim.erroCodigo,
        },
      }),
      // Só a dona do lease fecha o estado (se outra réplica assumiu um lease vencido, este fim não pisa no dela).
      db().hemovidaDoadorSyncEstado.updateMany({
        where: { id: ESTADO_ID, execucaoAtualId: execucaoId },
        data: {
          leaseAte: null,
          execucaoAtualId: null,
          ultimoStatus: fim.status,
          ultimoErroCodigo: fim.erroCodigo,
          updatedAt: fim.agora,
          ...(sucesso
            ? { ultimoSucessoEm: fim.agora, totalRegistros: fim.totalRegistros ?? 0, falhasConsecutivas: 0 }
            : { falhasConsecutivas: { increment: 1 } }),
        },
      }),
    ]);
  },

  async ler(): Promise<SyncEstado> {
    const row = await db().hemovidaDoadorSyncEstado.findUnique({ where: { id: ESTADO_ID } });
    return {
      leaseAte: row?.leaseAte ?? null,
      ultimaTentativaEm: row?.ultimaTentativaEm ?? null,
      ultimoSucessoEm: row?.ultimoSucessoEm ?? null,
      ultimoStatus: row?.ultimoStatus && STATUS_FINAIS.includes(row.ultimoStatus) ? (row.ultimoStatus as SyncStatusFinal) : null,
      ultimoErroCodigo: row?.ultimoErroCodigo ?? null,
      totalRegistros: row?.totalRegistros ?? 0,
      falhasConsecutivas: row?.falhasConsecutivas ?? 0,
      ultimoSyncManualEm: row?.ultimoSyncManualEm ?? null,
    };
  },

  async limparExecucoes(antesDe: Date) {
    const { count } = await db().hemovidaDoadorSyncExecucao.deleteMany({
      where: { iniciadoEm: { lt: antesDe }, status: { not: "EM_ANDAMENTO" } },
    });
    return count;
  },
};
