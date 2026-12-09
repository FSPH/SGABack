import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { ExistingMeta, ExistingSituacao, GoalsCounts, GoalsPlan } from "../domain/captacaoMetas.ts";
import type { Client } from "./CaptacaoAgenda.ts";

export type CampaignGoalsRows = { metas: ExistingMeta[]; situacoes: ExistingSituacao[] };

/** O que o replace-all fez (só ids e contagens: vai para a auditoria). */
export type GoalsApplied = {
  metasCreated: number[];
  metasUpdated: number[];
  metasRemoved: number[];
  situacoesCreated: number[];
  situacoesUpdated: number[];
  situacoesRemoved: number[];
  opcoes: { created: number; updated: number; removed: number };
};

/** Repositório das metas personalizadas e situações prioritárias da campanha (e das respostas do agendamento a elas). */
export class CaptacaoCampanhaMetaModel {
  /** Metas (com opções) e situações da campanha, na ordem gravada. */
  static async load(campanhaId: number, client: Client = db()): Promise<CampaignGoalsRows> {
    const [metas, situacoes] = await Promise.all([
      client.captacaoCampanhaMeta.findMany({
        where: { campanhaId },
        include: { opcoes: { orderBy: [{ ordem: "asc" }, { id: "asc" }] } },
        orderBy: [{ ordem: "asc" }, { id: "asc" }],
      }),
      client.captacaoCampanhaSituacao.findMany({ where: { campanhaId }, orderBy: [{ ordem: "asc" }, { id: "asc" }] }),
    ]);
    return { metas: metas ?? [], situacoes: situacoes ?? [] };
  }

  /**
   * Ids (entre os informados) que já têm resposta registrada (linha viva OU contador agregado > 0): não podem ser removidos,
   * nem ter o tipo da meta trocado. Só ids: nada do conteúdo das respostas é lido.
   */
  static async answered(usage: GoalsPlan["usage"], client: Client = db()) {
    const counted = { qtd: { gt: 0 } };
    const [opcoes, situacoes, metas, opcoesCount, situacoesCount, metasCount] = await Promise.all([
      usage.opcaoIds.length ? client.captacaoAgendamentoMeta.findMany({ where: { metaOpcaoId: { in: usage.opcaoIds } }, select: { metaOpcaoId: true }, distinct: ["metaOpcaoId"] }) : [],
      usage.situacaoIds.length ? client.captacaoAgendamentoMeta.findMany({ where: { situacaoId: { in: usage.situacaoIds } }, select: { situacaoId: true }, distinct: ["situacaoId"] }) : [],
      usage.metaIdsTypeChanged.length ? client.captacaoAgendamentoMeta.findMany({ where: { metaId: { in: usage.metaIdsTypeChanged } }, select: { metaId: true }, distinct: ["metaId"] }) : [],
      usage.opcaoIds.length ? client.captacaoCampanhaMetaContagem.findMany({ where: { metaOpcaoId: { in: usage.opcaoIds }, ...counted }, select: { metaOpcaoId: true } }) : [],
      usage.situacaoIds.length ? client.captacaoCampanhaMetaContagem.findMany({ where: { situacaoId: { in: usage.situacaoIds }, ...counted }, select: { situacaoId: true } }) : [],
      // Trocar o tipo de uma meta cujas opções já têm contador também reescreveria o histórico agregado.
      usage.metaIdsTypeChanged.length
        ? client.captacaoCampanhaMetaContagem.findMany({ where: { opcao: { metaId: { in: usage.metaIdsTypeChanged } }, ...counted }, select: { opcao: { select: { metaId: true } } } })
        : [],
    ]);
    const unique = (ids: (number | null | undefined)[]) => [...new Set(ids.filter((id): id is number => id != null))];
    return {
      opcaoIds: unique([...(opcoes ?? []).map((r) => r.metaOpcaoId), ...(opcoesCount ?? []).map((r) => r.metaOpcaoId)]),
      situacaoIds: unique([...(situacoes ?? []).map((r) => r.situacaoId), ...(situacoesCount ?? []).map((r) => r.situacaoId)]),
      metaIds: unique([...(metas ?? []).map((r) => r.metaId), ...(metasCount ?? []).map((r) => r.opcao?.metaId)]),
    };
  }

  /**
   * Há resposta (linha viva ou contador agregado > 0) a meta/situação desta campanha, de qualquer agenda? Barra a exclusão da campanha.
   */
  static async hasAnswers(campanhaId: number, client: Client = db()): Promise<boolean> {
    const found = await client.captacaoAgendamentoMeta.findFirst({
      where: { OR: [{ opcao: { parent: { campanhaId } } }, { situacao: { campanhaId } }] },
      select: { id: true },
    });
    if (found) return true;
    const counted = await client.captacaoCampanhaMetaContagem.findFirst({ where: { campanhaId, qtd: { gt: 0 } }, select: { id: true } });
    return Boolean(counted);
  }

  /** Grava o plano: remove, atualiza e cria (chamar numa transação com a campanha travada FOR UPDATE). */
  static async apply(tx: Client, campanhaId: number, plan: GoalsPlan): Promise<GoalsApplied> {
    const applied: GoalsApplied = {
      metasCreated: [],
      metasUpdated: [],
      metasRemoved: plan.removeMetaIds,
      situacoesCreated: [],
      situacoesUpdated: [],
      situacoesRemoved: plan.removeSituacaoIds,
      opcoes: { created: 0, updated: 0, removed: plan.removeOpcaoIds.length },
    };
    // Remoções primeiro: um nome liberado já pode ser reaproveitado pelo UNIQUE (meta, nome) nas gravações abaixo.
    if (plan.removeOpcaoIds.length) await tx.captacaoCampanhaMetaOpcao.deleteMany({ where: { id: { in: plan.removeOpcaoIds } } });
    if (plan.removeMetaIds.length) await tx.captacaoCampanhaMeta.deleteMany({ where: { id: { in: plan.removeMetaIds }, campanhaId } });
    if (plan.removeSituacaoIds.length) await tx.captacaoCampanhaSituacao.deleteMany({ where: { id: { in: plan.removeSituacaoIds }, campanhaId } });

    for (const m of plan.metas) {
      let metaId: number;
      if (m.id == null) {
        const created = await tx.captacaoCampanhaMeta.create({ data: { campanhaId, ...m.data }, select: { id: true } });
        metaId = created.id;
        applied.metasCreated.push(metaId);
      } else {
        metaId = m.id;
        await tx.captacaoCampanhaMeta.update({ where: { id: metaId }, data: m.data });
        applied.metasUpdated.push(metaId);
      }
      for (const o of m.opcoes) {
        if (o.id == null) {
          await tx.captacaoCampanhaMetaOpcao.create({ data: { metaId, ...o.data } });
          applied.opcoes.created += 1;
        } else {
          await tx.captacaoCampanhaMetaOpcao.update({ where: { id: o.id }, data: o.data });
          applied.opcoes.updated += 1;
        }
      }
    }
    for (const s of plan.situacoes) {
      if (s.id == null) {
        const created = await tx.captacaoCampanhaSituacao.create({ data: { campanhaId, ...s.data }, select: { id: true } });
        applied.situacoesCreated.push(created.id);
      } else {
        await tx.captacaoCampanhaSituacao.update({ where: { id: s.id }, data: s.data });
        applied.situacoesUpdated.push(s.id);
      }
    }
    return applied;
  }

  /**
   * Realizado = respostas vivas de agendamentos COMPARECEU ainda não anonimizados (das agendas da campanha) + contadores
   * agregados dos já anonimizados. Só contagens (nenhum dado pessoal é lido). Comparecimento = status COMPARECEU (o mesmo de
   * `indicators.attended`). O mesmo agendamento nunca está nos dois lados: a anonimização soma e APAGA a linha numa só transação.
   */
  static async counts(campanhaId: number, client: Client = db()): Promise<GoalsCounts> {
    const [rows, aggregated] = await Promise.all([
      client.captacaoAgendamentoMeta.groupBy({
        by: ["metaOpcaoId", "situacaoId"],
        where: { agendamento: { status: "COMPARECEU", anonymizedAt: null, agenda: { campanhaId } } },
        _count: { _all: true },
      }),
      client.captacaoCampanhaMetaContagem.findMany({ where: { campanhaId }, select: { metaOpcaoId: true, situacaoId: true, qtd: true } }),
    ]);
    const byOpcao = new Map<number, number>();
    const bySituacao = new Map<number, number>();
    const add = (opcaoId: number | null, situacaoId: number | null, qtd: number) => {
      if (opcaoId != null) byOpcao.set(opcaoId, (byOpcao.get(opcaoId) ?? 0) + qtd);
      if (situacaoId != null) bySituacao.set(situacaoId, (bySituacao.get(situacaoId) ?? 0) + qtd);
    };
    for (const r of rows ?? []) add(r.metaOpcaoId, r.situacaoId, r._count._all);
    for (const r of aggregated ?? []) add(r.metaOpcaoId, r.situacaoId, r.qtd);
    return { byOpcao, bySituacao };
  }

  /**
   * Fim das respostas de meta/situação dos agendamentos `ids` (caminho ÚNICO: cancelamento, exclusão pelo titular, anonimização
   * a pedido, pendente EXPIRADO e retenção automática). Nada de vínculo agendamento <-> resposta sobra.
   * - `keepAggregate` (só a retenção automática): as respostas de agendamentos COMPARECEU são somadas ao contador agregado da
   *   campanha ANTES de serem apagadas, num único comando (DELETE ... RETURNING alimenta o UPSERT): atômico e sem contagem em
   *   dobro mesmo com duas execuções concorrentes (a segunda espera o lock da linha e não acha mais nada para apagar).
   * - sem `keepAggregate` (pedido do titular, expirado, cancelado): apaga sem agregar (o titular pediu para sumir, e não houve doação).
   * Qualquer outro status que chegue com `keepAggregate` também é apagado sem somar.
   */
  static async discardAnswers(tx: Client, ids: number[], opts: { keepAggregate: boolean }): Promise<void> {
    if (ids.length === 0) return;
    if (opts.keepAggregate) {
      await tx.$executeRaw`
        WITH del AS (
          DELETE FROM "captacao_agendamento_metas" m
          USING "captacao_agendamentos" a, "captacao_agendas" g
          WHERE m."agendamento_id" = a."id" AND a."agenda_id" = g."id" AND g."campanha_id" IS NOT NULL
            AND a."status" = 'COMPARECEU' AND a."id" IN (${Prisma.join(ids)})
            AND a."empresa_operadora_id" = ${currentEmpresaId()} AND g."empresa_operadora_id" = ${currentEmpresaId()}
          RETURNING g."campanha_id" AS "campanha_id", m."meta_opcao_id" AS "meta_opcao_id", m."situacao_id" AS "situacao_id"
        ), agg AS (
          SELECT "campanha_id", "meta_opcao_id", "situacao_id", count(*)::int AS "qtd" FROM del GROUP BY 1, 2, 3
        ), por_situacao AS (
          INSERT INTO "captacao_campanha_meta_contagem" AS c ("campanha_id", "situacao_id", "qtd")
          SELECT "campanha_id", "situacao_id", "qtd" FROM agg WHERE "situacao_id" IS NOT NULL
          ON CONFLICT ("campanha_id", "situacao_id") WHERE "situacao_id" IS NOT NULL DO UPDATE SET "qtd" = c."qtd" + EXCLUDED."qtd"
          RETURNING 1
        )
        INSERT INTO "captacao_campanha_meta_contagem" AS c ("campanha_id", "meta_opcao_id", "qtd")
        SELECT "campanha_id", "meta_opcao_id", "qtd" FROM agg WHERE "meta_opcao_id" IS NOT NULL
        ON CONFLICT ("campanha_id", "meta_opcao_id") WHERE "meta_opcao_id" IS NOT NULL DO UPDATE SET "qtd" = c."qtd" + EXCLUDED."qtd"`;
    }
    await tx.captacaoAgendamentoMeta.deleteMany({ where: { agendamentoId: { in: ids } } });
  }
}
