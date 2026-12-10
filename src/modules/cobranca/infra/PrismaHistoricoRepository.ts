import type { Prisma } from "@prisma/client";
import type { HistoricoEstadoEntry, HistoricoRepository } from "../application/ports.ts";
import type { Db } from "./prismaDb.ts";

/** billing_state_history: toda transição de access_state (append-only). */
export class PrismaHistoricoRepository implements HistoricoRepository {
  constructor(private readonly db: Db) {}

  async record(e: HistoricoEstadoEntry): Promise<void> {
    await this.db.billingStateHistory.create({
      data: {
        contaId: e.contaId, fromState: e.de, toState: e.para, reason: e.reason, source: e.source, actorUserId: e.actorUserId,
        details: (e.details ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  }
}
