import type { Context } from "hono";

/**
 * Extrai o identificador numérico de um objeto `user` do barramento. Ausente, não numérico, vazio, 0 ou
 * negativo => null (nunca um id falso: a trilha de auditoria depende disso).
 */
export function getUserIdFromUser(user: any): number | null {
  if (!user) return null;
  const rawId = user.id ?? user.user ?? user.username;
  if (rawId == null || (typeof rawId === "string" && rawId.trim() === "")) return null;
  const id = Number(rawId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * Extrai o identificador numérico do operador do contexto autenticado.
 * @param c Contexto da requisição
 * @returns ID numérico do operador ou null
 */
export function getOperatorId(c: Context): number | null {
  return getUserIdFromUser(c.get("user"));
}

/**
 * Calcula o tempo de espera formatado em minutos/segundos a partir de uma data de criação.
 * 
 * @param createdAt Data de criação da senha
 * @returns String formatada (ex: "5m", "10m 30s")
 */
export function calculateWaitingTime(createdAt: Date): string {
  const diff = Date.now() - new Date(createdAt).getTime();
  const minutes = Math.floor(diff / 60000);
  const seconds = Math.floor((diff % 60000) / 1000);
  
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

/**
 * Seleciona a próxima senha da fila, priorizando as de prioridade legal.
 * 
 * @param tickets Lista de senhas em espera
 * @returns A próxima senha a ser chamada ou null
 */
export function getNextTicket(tickets: any[], alternationConfig?: { maxPriorityInRow: number, recentCalls: any[] }) {
  if (!tickets || tickets.length === 0) return null;
  
  if (alternationConfig && alternationConfig.maxPriorityInRow > 0) {
    const { maxPriorityInRow, recentCalls } = alternationConfig;
    
    let priorityCount = 0;
    for (const call of recentCalls) {
      if (call.isPriority) {
        priorityCount++;
      } else {
        break;
      }
    }

    if (priorityCount >= maxPriorityInRow) {
      // Força a chamar uma senha normal se houver
      const normalTicket = tickets.find(t => !t.isPriority);
      if (normalTicket) return normalTicket;
    }
  }

  // Primeiramente, prioridades legais
  const priorityTickets = tickets.filter(t => t.isPriority);
  if (priorityTickets.length > 0) {
    return priorityTickets[0]; // Os tickets já devem vir ordenados por createdAt do banco
  }
  
  // Depois, ordem normal de chegada
  return tickets[0];
}
