import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import type { QuestionarioInput } from "../domain/captacao.ts";
import type { Client } from "./CaptacaoAgenda.ts";

const fullInclude = {
  perguntas: { orderBy: { sortOrder: "asc" }, include: { opcoes: { orderBy: { sortOrder: "asc" } } } },
  regras: { orderBy: { id: "asc" } },
} satisfies Prisma.CaptacaoQuestionarioInclude;

export type QuestionarioFull = Prisma.CaptacaoQuestionarioGetPayload<{ include: typeof fullInclude }>;

/**
 * Repositório do questionário versionado. Só o DRAFT é mutável; PUBLISHED/ARCHIVED nunca são
 * alterados aqui além da troca de status (agendamentos e respostas apontam para eles).
 */
export class CaptacaoQuestionarioModel {
  static findById(id: number, client: Client = db()): Promise<QuestionarioFull | null> {
    return client.captacaoQuestionario.findUnique({ where: { id }, include: fullInclude });
  }

  static findDraft(agendaId: number, client: Client = db()): Promise<QuestionarioFull | null> {
    return client.captacaoQuestionario.findFirst({ where: { agendaId, status: "DRAFT" }, include: fullInclude });
  }

  static listVersions(agendaId: number) {
    return db().captacaoQuestionario.findMany({
      where: { agendaId },
      select: { id: true, version: true, status: true, publishedAt: true },
      orderBy: { version: "desc" },
    });
  }

  /** Grava o rascunho inteiro (substitui perguntas/opções/regras). Chamar dentro de transação com a agenda travada. */
  static async saveDraft(tx: Client, agendaId: number, input: QuestionarioInput): Promise<number> {
    const title = input.title ?? null;
    let draftId: number;
    const draft = await tx.captacaoQuestionario.findFirst({ where: { agendaId, status: "DRAFT" }, select: { id: true } });

    if (draft) {
      draftId = draft.id;
      await tx.captacaoRegraInelegibilidade.deleteMany({ where: { questionarioId: draftId } });
      await tx.captacaoPergunta.deleteMany({ where: { questionarioId: draftId } });
      await tx.captacaoQuestionario.update({ where: { id: draftId }, data: { title } });
    } else {
      const last = await tx.captacaoQuestionario.findFirst({
        where: { agendaId },
        orderBy: { version: "desc" },
        select: { version: true },
      });
      const created = await tx.captacaoQuestionario.create({
        data: { agendaId, version: (last?.version ?? 0) + 1, status: "DRAFT", title },
        select: { id: true },
      });
      draftId = created.id;
    }

    const idByKey = new Map<string, number>();
    for (const [i, p] of input.perguntas.entries()) {
      const created = await tx.captacaoPergunta.create({
        data: {
          questionarioId: draftId,
          key: p.key,
          text: p.text,
          helpText: p.helpText ?? null,
          type: p.type,
          required: p.required,
          sortOrder: i,
          opcoes: { create: p.opcoes.map((o, j) => ({ value: o.value, label: o.label, sortOrder: j })) },
        },
        select: { id: true },
      });
      idByKey.set(p.key, created.id);
    }

    if (input.regras.length) {
      await tx.captacaoRegraInelegibilidade.createMany({
        data: input.regras.map((r) => ({
          questionarioId: draftId,
          perguntaId: idByKey.get(r.perguntaKey)!,
          operator: r.operator,
          value: r.value as Prisma.InputJsonValue,
          description: r.description ?? null,
          action: r.action,
        })),
      });
    }
    return draftId;
  }

  /** Promove o rascunho a publicado (arquivando o anterior) e aponta a agenda para ele. */
  static async promoteDraft(tx: Client, agendaId: number, draftId: number, now: Date) {
    await tx.captacaoQuestionario.updateMany({ where: { agendaId, status: "PUBLISHED" }, data: { status: "ARCHIVED" } });
    await tx.captacaoQuestionario.update({ where: { id: draftId }, data: { status: "PUBLISHED", publishedAt: now } });
    await tx.captacaoAgenda.update({ where: { id: agendaId }, data: { publishedQuestionnaireId: draftId } });
  }
}
