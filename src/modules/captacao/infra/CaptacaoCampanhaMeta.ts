import { db } from "../../../platform/db/prisma.ts";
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
   * Ids (entre os informados) que já têm resposta registrada: não podem ser removidos, nem ter o tipo da meta trocado.
   * Só ids: nada do conteúdo das respostas é lido.
   */
  static async answered(usage: GoalsPlan["usage"], client: Client = db()) {
    const [opcoes, situacoes, metas] = await Promise.all([
      usage.opcaoIds.length ? client.captacaoAgendamentoMeta.findMany({ where: { metaOpcaoId: { in: usage.opcaoIds } }, select: { metaOpcaoId: true }, distinct: ["metaOpcaoId"] }) : [],
      usage.situacaoIds.length ? client.captacaoAgendamentoMeta.findMany({ where: { situacaoId: { in: usage.situacaoIds } }, select: { situacaoId: true }, distinct: ["situacaoId"] }) : [],
      usage.metaIdsTypeChanged.length ? client.captacaoAgendamentoMeta.findMany({ where: { metaId: { in: usage.metaIdsTypeChanged } }, select: { metaId: true }, distinct: ["metaId"] }) : [],
    ]);
    return {
      opcaoIds: (opcoes ?? []).map((r) => r.metaOpcaoId!),
      situacaoIds: (situacoes ?? []).map((r) => r.situacaoId!),
      metaIds: (metas ?? []).map((r) => r.metaId!),
    };
  }

  /** Há resposta de algum agendamento (de qualquer agenda) a meta/situação desta campanha? Barra a exclusão da campanha. */
  static async hasAnswers(campanhaId: number, client: Client = db()): Promise<boolean> {
    const found = await client.captacaoAgendamentoMeta.findFirst({
      where: { OR: [{ opcao: { parent: { campanhaId } } }, { situacao: { campanhaId } }] },
      select: { id: true },
    });
    return Boolean(found);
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
   * Realizado: agendamentos COMPARECEU das agendas da campanha, por opção e por situação. Só contagens (nenhum dado
   * pessoal é lido). Comparecimento = status COMPARECEU (o mesmo de `indicators.attended`).
   */
  static async counts(campanhaId: number, client: Client = db()): Promise<GoalsCounts> {
    const rows = await client.captacaoAgendamentoMeta.groupBy({
      by: ["metaOpcaoId", "situacaoId"],
      where: { agendamento: { status: "COMPARECEU", agenda: { campanhaId } } },
      _count: { _all: true },
    });
    const byOpcao = new Map<number, number>();
    const bySituacao = new Map<number, number>();
    for (const r of rows ?? []) {
      if (r.metaOpcaoId != null) byOpcao.set(r.metaOpcaoId, (byOpcao.get(r.metaOpcaoId) ?? 0) + r._count._all);
      if (r.situacaoId != null) bySituacao.set(r.situacaoId, (bySituacao.get(r.situacaoId) ?? 0) + r._count._all);
    }
    return { byOpcao, bySituacao };
  }

  /** Apaga as respostas dos agendamentos `ids` (cancelamento e exclusão pelo titular). */
  static async deleteAnswers(tx: Client, ids: number[]): Promise<void> {
    if (ids.length) await tx.captacaoAgendamentoMeta.deleteMany({ where: { agendamentoId: { in: ids } } });
  }
}
