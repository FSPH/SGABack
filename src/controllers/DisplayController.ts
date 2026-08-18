import { Context } from "hono";
import { db } from "../lib/prisma.ts";
import { getStartOfToday } from "../lib/dateUtils";

export class DisplayController {
  static async getDisplayData(c: Context) {
    try {
      const panelParam = c.req.param("panelId");
      const panelId = panelParam ? parseInt(panelParam) : null;
      const prisma = db();

      let settings: any = null;
      let serviceIds: number[] = [];
      let roomIds: number[] = [];

      if (panelId && !isNaN(panelId)) {
        settings = await prisma.displaySettings.findUnique({
          where: { id: panelId },
          include: {
            service: true,
            panelServices: true,
            panelRooms: true,
          }
        });
        if (settings) {
          serviceIds = settings.panelServices.map((ps: any) => ps.serviceId);
          roomIds = settings.panelRooms.map((pr: any) => pr.roomId);
        }
      }

      const startOfDay = getStartOfToday();

      // Monta as condições do filtro com base no vínculo de serviços e salas
      const getFilterConditions = () => {
        const cond: any = {};
        
        // Se houver serviços específicos configurados para este painel, filtramos por eles
        if (serviceIds.length > 0) {
          cond.serviceId = { in: serviceIds };
        } else if (settings?.serviceId) {
          // Retrocompatibilidade se tiver apenas serviceId antigo setado
          cond.serviceId = settings.serviceId;
        }

        // Se houver salas configuradas para este painel, filtramos por elas
        if (roomIds.length > 0) {
          cond.roomId = { in: roomIds };
        }

        return cond;
      };

      const filterConditions = getFilterConditions();

      // Current call (most recently called ticket in this panel that is still in "called" status)
      const currentCall = await prisma.ticket.findFirst({
        where: { 
          status: "called",
          calledAt: { not: null },
          roomId: roomIds.length > 0 ? { in: roomIds } : undefined,
          serviceId: serviceIds.length > 0 ? { in: serviceIds } : (settings?.serviceId || undefined),
          createdAt: { gte: startOfDay },
        },
        orderBy: { calledAt: "desc" },
        include: { service: true, room: true }
      });

      // Last 5 calls (excluding the current one)
      const lastCalls = await prisma.ticket.findMany({
        where: { 
          calledAt: { not: null },
          serviceId: serviceIds.length > 0 ? { in: serviceIds } : (settings?.serviceId || undefined),
          createdAt: { gte: startOfDay },
          ...(currentCall ? { id: { not: currentCall.id } } : {}),
          ...(roomIds.length > 0 ? {
            OR: [
              { roomId: { in: roomIds } },
              ...roomIds.flatMap(id => [
                { calledRooms: { equals: String(id) } },
                { calledRooms: { startsWith: `${id},` } },
                { calledRooms: { endsWith: `,${id}` } },
                { calledRooms: { contains: `,${id},` } }
              ])
            ]
          } : {})
        },
        orderBy: { calledAt: "desc" },
        take: 5,
        include: { service: true, room: true }
      });

      // Next 5 waiting
      const nextCalls = await prisma.ticket.findMany({
        where: { 
          status: "waiting",
          createdAt: { gte: startOfDay },
          // Apenas os serviços que este painel gerencia
          serviceId: serviceIds.length > 0 ? { in: serviceIds } : (settings?.serviceId || undefined),
        },
        orderBy: { createdAt: "asc" },
        take: 5,
        include: { service: true }
      });

      // 1. Buscar passos do workflow que estão associados às salas deste painel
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
          priority_type: t.priorityType,
          created_at: t.createdAt ? t.createdAt.toISOString() : null
        };
      };

      return c.json({
        currentCall: currentCall ? mapTicket(currentCall) : null,
        lastCalls: lastCalls.map(mapTicket),
        nextCalls: nextCalls.map(mapTicket),
        media: settings ? {
          type: settings.mediaType,
          url: settings.mediaUrl,
          videoPlaylist: settings.videoPlaylist ? JSON.parse(settings.videoPlaylist) : [],
          youtubeLoop: (settings as any).youtubeLoop !== undefined ? (settings as any).youtubeLoop : true,
          playMediaAudio: settings.playMediaAudio
        } : {
          type: 'youtube',
          url: 'https://www.youtube.com/embed/jfKfPfyJRdk?autoplay=1&mute=1&loop=1&playlist=jfKfPfyJRdk&controls=0&modestbranding=1',
          videoPlaylist: [],
          youtubeLoop: true,
          playMediaAudio: false
        }
      });
    } catch (err: any) {
      console.error("Display Controller Error:", err);
      return c.json({ error: err.message }, 500);
    }
  }
}
