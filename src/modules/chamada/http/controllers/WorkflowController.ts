import { Context } from "hono";
import { db } from "../../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../../platform/tenant/tenantContext.ts";
import { broadcastUpdate } from "../../infra/realtime/websocket";
import { uniqueIds } from "../../domain/ids.ts";
import { assertTenantRefs } from "../../infra/tenantRefs.ts";

/** UNIQUE (workflow_id, step_order) no banco: ordem repetida no corpo vira 400 antes de gravar. */
export function hasDuplicateStepOrder(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false;
  const orders = steps.map((s: any) => Number(s?.step_order));
  return new Set(orders).size !== orders.length;
}

/** Alternância da etapa: inteiro de 0 a 100 (0 = desligada); ausente/inválido = sem regra própria (vale a da sala). */
export function alternationOf(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}

const DUPLICATE_STEP_ORDER = { success: false, code: "DUPLICATE_STEP_ORDER", error: "Duas etapas com a mesma ordem" };
const SERVICE_REQUIRED = { success: false, code: "SERVICE_REQUIRED", error: "Informe o serviço (service_id) do fluxo para criar etapas" };

/**
 * Serviço e salas do fluxo precisam ser da empresa do contexto (as FKs do banco não distinguem empresas). Etapa sem `service_id` no
 * fluxo não é mais aceita (antes caía no serviço 1, que pode ser de outra empresa). Devolve a resposta 400 quando falta o serviço.
 */
async function validateWorkflowRefs(serviceId: unknown, steps: unknown): Promise<Response | null> {
  const stepList = Array.isArray(steps) ? steps : [];
  if (stepList.length > 0 && (serviceId === null || serviceId === undefined)) return Response.json(SERVICE_REQUIRED, { status: 400 });
  await assertTenantRefs({ service: [serviceId as number | null | undefined], room: stepList.flatMap((st: any) => uniqueIds(st?.room_ids)) });
  return null;
}

export class WorkflowController {
  static async listWorkflows(c: Context) {
    const prisma = db();
    const data = await prisma.workflow.findMany({
      orderBy: { name: "asc" },
      include: {
        service: true,
        steps: {
          orderBy: { stepOrder: "asc" },
          include: { workflowStepRooms: { include: { room: true } } },
        },
      },
    });

    return c.json(
      data.map((w: any) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        service_id: w.serviceId,
        is_active: w.isActive ? 1 : 0,
        service_name: w.service?.name,
        service_prefix: w.service?.prefix,
        service_color: w.service?.color,
        steps: w.steps.map((step: any) => ({
          id: step.id,
          name: step.name,
          step_order: step.stepOrder,
          is_optional: step.isOptional ? 1 : 0,
          priority_alternation_count: step.priorityAlternationCount ?? null,
          rooms: step.workflowStepRooms.map((ws: any) => ({
            id: ws.room.id,
            name: ws.room.name,
            room_type: ws.room.roomType,
            can_finalize: (ws.room as any).canFinalize ? 1 : 0,
          })),
        })),
      }))
    );
  }

  static async createWorkflow(c: Context) {
    const prisma = db();
    const { name, description, is_active, service_id, steps } = await c.req.json();
    if (hasDuplicateStepOrder(steps)) return c.json(DUPLICATE_STEP_ORDER, 400);
    const invalid = await validateWorkflowRefs(service_id, steps);
    if (invalid) return invalid;

    const workflow = await prisma.workflow.create({
      data: {
        empresaOperadoraId: currentEmpresaId(),
        name,
        description: description ?? null,
        isActive: !!is_active,
        serviceId: service_id ?? null,
        steps: {
          create:
            steps?.map((step: any) => ({
              serviceId: service_id,
              name: step.name,
              stepOrder: step.step_order,
              isOptional: !!step.is_optional,
              priorityAlternationCount: alternationOf(step.priority_alternation_count),
              workflowStepRooms: {
                create: uniqueIds(step.room_ids).map((roomId) => ({ roomId })),
              },
            })) ?? [],
        },
      },
    });

    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ id: workflow.id, success: true });
  }

  static async updateWorkflow(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const { name, description, is_active, service_id, steps } = await c.req.json();
    if (hasDuplicateStepOrder(steps)) return c.json(DUPLICATE_STEP_ORDER, 400);
    const invalid = await validateWorkflowRefs(service_id, steps);
    if (invalid) return invalid;

    await prisma.workflow.update({
      where: { id },
      data: {
        name,
        description: description ?? null,
        isActive: !!is_active,
        serviceId: service_id ?? null,
        steps: {
          deleteMany: {},
          create:
            steps?.map((step: any) => ({
              serviceId: service_id,
              name: step.name,
              stepOrder: step.step_order,
              isOptional: !!step.is_optional,
              priorityAlternationCount: alternationOf(step.priority_alternation_count),
              workflowStepRooms: {
                create: uniqueIds(step.room_ids).map((roomId) => ({ roomId })),
              },
            })) ?? [],
        },
      },
    });

    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }

  /**
   * Edição granular de UMA etapa (nome, opcional e/ou salas) sem recriar o fluxo: o que não vier no corpo não muda,
   * `room_ids` substitui o conjunto de salas (diff: remove as que saíram, cria só as novas). Ordem das etapas não muda aqui.
   */
  static async updateStep(c: Context) {
    const prisma = db();
    const workflowId = Number(c.req.param("id"));
    const stepId = Number(c.req.param("stepId"));
    if (!Number.isInteger(workflowId) || workflowId <= 0 || !Number.isInteger(stepId) || stepId <= 0) {
      return c.json({ success: false, code: "INVALID_STEP", error: "Etapa inválida" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ success: false, code: "INVALID_STEP", error: "Corpo inválido" }, 400);

    const data: { name?: string; isOptional?: boolean; priorityAlternationCount?: number } = {};
    if (body.priority_alternation_count !== undefined) {
      const n = alternationOf(body.priority_alternation_count);
      if (n === null) return c.json({ success: false, code: "INVALID_ALTERNATION", error: "A alternância deve ser um inteiro de 0 a 100" }, 400);
      data.priorityAlternationCount = n;
    }
    if (body.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 100) {
        return c.json({ success: false, code: "INVALID_STEP_NAME", error: "Nome da etapa obrigatório (até 100 caracteres)" }, 400);
      }
      data.name = name;
    }
    if (body.is_optional !== undefined) data.isOptional = body.is_optional === true || body.is_optional === 1;
    const roomIds = body.room_ids !== undefined ? uniqueIds(body.room_ids) : null;
    if (body.room_ids !== undefined && (!Array.isArray(body.room_ids) || roomIds!.length === 0)) {
      return c.json({ success: false, code: "STEP_NEEDS_ROOM", error: "A etapa precisa de ao menos uma sala" }, 400);
    }

    const step = await prisma.workflowStep.findFirst({ where: { id: stepId, workflowId }, select: { id: true } });
    if (!step) return c.json({ success: false, code: "STEP_NOT_FOUND", error: "Etapa não encontrada neste fluxo" }, 404);

    if (roomIds) {
      const found = await prisma.room.count({ where: { id: { in: roomIds } } });
      if (found !== roomIds.length) {
        return c.json({ success: false, code: "ROOM_NOT_FOUND", error: "Alguma sala informada não existe" }, 400);
      }
    }

    await prisma.$transaction(async (tx) => {
      if (Object.keys(data).length > 0) await tx.workflowStep.update({ where: { id: stepId }, data });
      if (roomIds) {
        await tx.workflowStepRoom.deleteMany({ where: { workflowStepId: stepId, roomId: { notIn: roomIds } } });
        await tx.workflowStepRoom.createMany({
          data: roomIds.map((roomId) => ({ workflowStepId: stepId, roomId })),
          skipDuplicates: true,
        });
      }
    });

    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }

  static async deleteWorkflow(c: Context) {
    const id = Number(c.req.param("id"));
    await db().workflow.delete({ where: { id } });
    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }

  static async toggleWorkflow(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const workflow = await prisma.workflow.findUnique({ where: { id } });
    // Inexistente ou de outra empresa (o db() escopado não o enxerga): 404, nunca "sucesso" silencioso.
    if (!workflow) return c.json({ error: "Fluxo não encontrado", code: "NOT_FOUND" }, 404);
    await prisma.workflow.update({ where: { id }, data: { isActive: !workflow.isActive } });
    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }
}
