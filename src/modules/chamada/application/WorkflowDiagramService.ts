import { db } from "../../../platform/db/prisma.ts";
import { buildWorkflowDiagram, type DiagramEvent, type LiveCounts } from "../domain/workflowDiagram.ts";
import { resolveRoomReportRange, type RoomReportPeriod } from "../domain/roomReport.ts";

/** Tetos de leitura: um fluxo muito movimentado no mês pode passar disso; a resposta avisa em `truncated`. */
const TICKET_LIMIT = 10_000;
const ACTIVE = ["waiting", "called", "in_service", "paused"] as const;

export type DiagramPeriod = Exclude<RoomReportPeriod, "custom">;
export const DIAGRAM_PERIODS: readonly DiagramPeriod[] = ["today", "week", "month"];

export type WorkflowDiagramResult =
  | { ok: false; status: 404; message: string }
  | { ok: true; body: ReturnType<typeof buildWorkflowDiagram> & { workflowId: number; name: string; serviceName: string | null; period: DiagramPeriod; from: string; to: string; truncated: boolean } };

export class WorkflowDiagramService {
  /** Diagrama do fluxo no período. Só números e nomes de cadastro (etapas e salas): nenhum dado de cliente. */
  static async get(workflowId: number, period: DiagramPeriod, now = new Date()): Promise<WorkflowDiagramResult> {
    const prisma = db();
    const workflow = await prisma.workflow.findUnique({
      where: { id: workflowId },
      select: { id: true, name: true, service: { select: { name: true } }, steps: { orderBy: { stepOrder: "asc" }, select: { stepOrder: true, name: true, workflowStepRooms: { select: { room: { select: { name: true } } } } } } },
    });
    if (!workflow) return { ok: false, status: 404, message: "Fluxo não encontrado" };
    const range = resolveRoomReportRange(period, now);
    if (range.ok === false) return { ok: false, status: 404, message: range.message };

    const tickets = await prisma.ticket.findMany({
      where: { workflowId, createdAt: { gte: range.from, lt: range.to } },
      select: { id: true }, orderBy: { id: "asc" }, take: TICKET_LIMIT + 1,
    });
    const truncated = tickets.length > TICKET_LIMIT;
    const ids = tickets.slice(0, TICKET_LIMIT).map((t) => t.id);
    const rows = ids.length
      ? await prisma.ticketEvent.findMany({
          where: { ticketId: { in: ids } },
          select: { id: true, ticketId: true, eventType: true, occurredAt: true, operatorId: true, step: true, roomId: true, reason: true },
          orderBy: [{ ticketId: "asc" }, { occurredAt: "asc" }, { id: "asc" }],
        })
      : [];
    const events: DiagramEvent[] = rows.map((r) => ({ ...r, id: Number(r.id), workflowId, reason: r.reason }));

    const groups = await prisma.ticket.groupBy({ by: ["currentStep", "status"], where: { workflowId, status: { in: [...ACTIVE] } }, _count: { _all: true } });
    const live: LiveCounts = {};
    for (const g of groups) {
      const step = g.currentStep ?? 1;
      const c = (live[step] ??= { queue: 0, serving: 0 });
      if (g.status === "waiting") c.queue += g._count._all;
      else c.serving += g._count._all;
    }

    const diagram = buildWorkflowDiagram(
      workflow.steps.map((s) => ({ order: s.stepOrder, name: s.name ?? `Etapa ${s.stepOrder}`, rooms: s.workflowStepRooms.map((r) => r.room.name).sort((a, b) => a.localeCompare(b, "pt-BR")) })),
      events, live,
    );
    return { ok: true, body: { ...diagram, workflowId, name: workflow.name, serviceName: workflow.service?.name ?? null, period, from: range.from.toISOString(), to: range.to.toISOString(), truncated } };
  }
}
