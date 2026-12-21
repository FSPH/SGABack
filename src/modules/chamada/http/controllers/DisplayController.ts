import { Context } from "hono";
import { db } from "../../../../platform/db/prisma.ts";
import { getStartOfToday } from "../../domain/dateUtils";
import { etapasExclusivas, foraDeSalasExclusivas } from "../../domain/painelEscopo.ts";
import { loadPriorityCatalog, resolvePriorityInfo } from "../../domain/priorityInfo.ts";

function parsePlaylist(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export class DisplayController {
  static async getDisplayData(c: Context) {
    try {
      const panelParam = c.req.param("panelId");
      const panelId = panelParam ? Number(panelParam) : NaN;
      const prisma = db();

      // Fail-closed: sem painel identificável não há o que exibir (nunca "todas as chamadas").
      if (!Number.isInteger(panelId) || panelId <= 0) {
        return c.json({ error: "Painel não encontrado" }, 404);
      }

      const settings: any = await prisma.displaySettings.findUnique({
        where: { id: panelId },
        include: { service: true, panelServices: true, panelRooms: true },
      });
      if (!settings) {
        return c.json({ error: "Painel não encontrado" }, 404);
      }
      // Painel desativado: o link fica fora do ar (mesma resposta de "não encontrado", sem vazar chamadas).
      if (settings.isActive === false) {
        return c.json({ error: "Painel não encontrado" }, 404);
      }

      const serviceIds: number[] = settings.panelServices.map((ps: any) => ps.serviceId);
      const roomIds: number[] = settings.panelRooms.map((pr: any) => pr.roomId);
      // Retrocompatibilidade: serviceId legado só vale quando não há serviços N:N configurados
      if (serviceIds.length === 0 && settings.serviceId) serviceIds.push(settings.serviceId);

      const media = {
        type: settings.mediaType,
        url: settings.mediaUrl,
        videoPlaylist: parsePlaylist(settings.videoPlaylist),
        youtubeLoop: settings.youtubeLoop !== undefined ? settings.youtubeLoop : true,
        playMediaAudio: settings.playMediaAudio,
      };

      // Sem serviços e sem salas escolhidos, mas com unidade: o painel chama todos os serviços ativos da unidade.
      const unitScope: number | null = serviceIds.length === 0 && roomIds.length === 0 && settings.unitId ? Number(settings.unitId) : null;

      // Painel sem nenhuma alocação (serviço/sala/unidade) não exibe chamadas.
      if (serviceIds.length === 0 && roomIds.length === 0 && unitScope === null) {
        return c.json({ currentCall: null, lastCalls: [], nextCalls: [], media });
      }

      const startOfDay = getStartOfToday();

      // Exclusividade de sala: painel SEM salas (só serviços/unidade) não mostra as salas escolhidas em OUTRO painel ativo da mesma empresa.
      // Painel com salas não muda (só as dele).
      const salasExclusivas: number[] =
        roomIds.length === 0
          ? [
              ...new Set<number>(
                (
                  await prisma.displayPanelRoom.findMany({
                    where: { panelId: { not: panelId }, panel: { isActive: true, empresaOperadoraId: settings.empresaOperadoraId } },
                    select: { roomId: true },
                  })
                ).map((r: { roomId: number }) => r.roomId),
              ),
            ]
          : [];
      const foraDasSalasDeOutros = foraDeSalasExclusivas(salasExclusivas);

      // Filtro único de alocação, aplicado em todas as consultas do painel.
      const serviceCond = serviceIds.length > 0 ? { serviceId: { in: serviceIds } } : unitScope !== null ? { unitId: unitScope } : {};
      // Senha está numa sala do painel OU foi chamada por uma delas (linha do tempo ticket_events: toda chamada,
      // inclusive o "chamar próxima", grava o evento com a sala; substitui a antiga coluna CSV called_rooms).
      const calledInPanelRooms = roomIds.length > 0
        ? {
            OR: [
              { roomId: { in: roomIds } },
              { events: { some: { eventType: { in: ["called", "recalled"] }, roomId: { in: roomIds } } } },
            ]
          }
        : {};

      // Current call (most recently called ticket in this panel that is still in "called" status)
      const currentCall = await prisma.ticket.findFirst({
        where: {
          status: "called",
          calledAt: { not: null },
          createdAt: { gte: startOfDay },
          ...serviceCond,
          ...(roomIds.length > 0 ? { roomId: { in: roomIds } } : {}),
          ...foraDasSalasDeOutros,
        },
        orderBy: { calledAt: "desc" },
        include: { service: true, room: true }
      });

      // Last 5 calls (excluding the current one)
      const lastCalls = await prisma.ticket.findMany({
        where: {
          calledAt: { not: null },
          status: { not: "waiting" }, // ticket devolvido à fila não é "chamada recente"
          createdAt: { gte: startOfDay },
          ...serviceCond,
          ...(currentCall ? { id: { not: currentCall.id } } : {}),
          ...calledInPanelRooms,
          ...foraDasSalasDeOutros,
        },
        orderBy: { calledAt: "desc" },
        take: 5,
        include: { service: true, room: true }
      });

      // Serviços atendidos pelas salas do painel (painel só de salas não tem serviço explícito)
      const waitingServiceIds = serviceIds.length > 0
        ? serviceIds
        : unitScope !== null
          ? (await prisma.service.findMany({ where: { unitId: unitScope, isActive: true }, select: { id: true } })).map((s: any) => s.id)
          : (await prisma.serviceRoom.findMany({
              where: { roomId: { in: roomIds } },
              select: { serviceId: true },
            })).map((sr: any) => sr.serviceId);

      // Passos do workflow associados às salas deste painel
      const panelWorkflowSteps = roomIds.length > 0
        ? await prisma.workflowStep.findMany({
            where: { workflowStepRooms: { some: { roomId: { in: roomIds } } } },
            select: { workflowId: true, stepOrder: true }
          })
        : [];

      // Mapeamento rápido: workflowId -> lista de stepOrders vinculados a este painel
      const panelStepsMap = new Map<number, number[]>();
      for (const ws of panelWorkflowSteps) {
        const list = panelStepsMap.get(ws.workflowId) || [];
        list.push(ws.stepOrder);
        panelStepsMap.set(ws.workflowId, list);
      }

      // Next 5 waiting: do(s) serviço(s) do painel e, em workflow, só se a etapa atual for das salas do painel
      const waitingCandidates = waitingServiceIds.length === 0 ? [] : await prisma.ticket.findMany({
        where: {
          status: "waiting",
          createdAt: { gte: startOfDay },
          serviceId: { in: waitingServiceIds },
        },
        orderBy: { createdAt: "asc" },
        take: 100,
        include: { service: true }
      });
      // Painel sem salas: quem espera numa etapa de workflow que só tem salas exclusivas de outro painel não é "próxima senha" daqui.
      const etapasDeOutros =
        salasExclusivas.length > 0
          ? etapasExclusivas(
              (
                await prisma.workflowStep.findMany({
                  where: { workflowStepRooms: { some: { roomId: { in: salasExclusivas } } } },
                  select: { workflowId: true, stepOrder: true, workflowStepRooms: { select: { roomId: true } } },
                })
              ).map((w: any) => ({ workflowId: w.workflowId, stepOrder: w.stepOrder, roomIds: w.workflowStepRooms.map((r: any) => r.roomId) })),
              new Set(salasExclusivas),
            )
          : new Map<number, Set<number>>();
      const nextCalls = waitingCandidates
        .filter((t: any) => {
          if (roomIds.length === 0) return !(t.workflowId && etapasDeOutros.get(t.workflowId)?.has(t.currentStep ?? 1));
          if (!t.workflowId) return true;
          const steps = panelStepsMap.get(t.workflowId);
          return !!steps && steps.includes(t.currentStep ?? 1);
        })
        .slice(0, 5);

      const priorityCatalog = await loadPriorityCatalog();

      // Map to snake_case for frontend safely without prototype spread issues
      const mapTicket = (t: any) => {
        if (!t) return null;

        // Determinar o status do ticket específico para este painel
        let computedStatus = t.status;

        if (t.workflowId && t.currentStep) {
          const associatedSteps = panelStepsMap.get(t.workflowId) || [];
          
          if (t.workflowCompleted) {
            computedStatus = "finished";
          } else if (associatedSteps.length > 0) {
            const maxAssociatedStep = Math.max(...associatedSteps);
            
            // Se o ticket já avançou de etapa no workflow para além da etapa deste painel
            if (t.currentStep > maxAssociatedStep) {
              computedStatus = "finished";
            } 
            // Se o ticket está na etapa deste painel mas foi movido/chamado em uma sala que não pertence a este painel
            else if (t.roomId && !roomIds.includes(t.roomId)) {
              computedStatus = "finished";
            }
          }
        }

        return {
          id: t.id,
          ticket_number: t.ticketNumber,
          service_name: t.service?.name || '',
          room_name: t.room?.name || '',
          room_type: t.room?.roomType || '',
          is_priority: t.isPriority ? 1 : 0,
          called_at: t.calledAt ? t.calledAt.toISOString() : null,
          color: t.service?.color || '#2563eb',
          customer_name: t.customerName || '',
          status: computedStatus, // Envia o status computado/etapa específico para o painel!
          // Painel público: só tipo/nome/emoji da prioridade (catálogo), nunca dado pessoal
          ...resolvePriorityInfo(t, priorityCatalog),
          created_at: t.createdAt ? t.createdAt.toISOString() : null
        };
      };

      return c.json({
        currentCall: currentCall ? mapTicket(currentCall) : null,
        lastCalls: lastCalls.map(mapTicket),
        nextCalls: nextCalls.map(mapTicket),
        media
      });
    } catch (err: any) {
      console.error("Display Controller Error:", err);
      return c.json({ error: "Erro ao carregar o painel" }, 500);
    }
  }
}
