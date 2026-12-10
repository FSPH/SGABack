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
 * Seleciona a próxima senha da fila, priorizando as de prioridade legal (maior nível primeiro; empate = ordem de chegada).
 * 
 * @param tickets Lista de senhas em espera
 * @returns A próxima senha a ser chamada ou null
 */
export function getNextTicket(tickets: any[], alternationConfig?: { maxPriorityInRow: number, recentCalls: any[] }, levelOf: (ticket: any) => number = () => 1) {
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
    // Maior nível primeiro; no mesmo nível vale a ordem de chegada (os tickets já vêm ordenados por createdAt do banco).
    return priorityTickets.reduce((best, t) => (levelOf(t) > levelOf(best) ? t : best));
  }
  
  // Depois, ordem normal de chegada
  return tickets[0];
}
