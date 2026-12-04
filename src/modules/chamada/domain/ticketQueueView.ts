/**
 * Visão pública da fila para quem acompanha a senha pelo celular: posição aproximada, fila de espera e total na unidade.
 * Puro (sem banco). Só números de senha: nenhum nome nem dado de cliente.
 */
export interface QueueEntry {
  id: number;
  ticketNumber: string;
  isPriority: boolean;
  priorityType: string | null;
  createdAt: Date;
}

export interface QueueView {
  /** Quantas senhas serão chamadas antes da minha (só quando estou aguardando). */
  ahead: number;
  /** Fila em ordem de chamada, limitada às mais próximas, com a minha marcada. */
  line: Array<{ position: number; ticketNumber: string; mine: boolean }>;
  /** Quantas senhas há depois do trecho mostrado (para "+N"). */
  more: number;
}

const LINE_LIMIT = 6;

/** Mesma regra da chamada: prioridade primeiro (maior nível antes), depois ordem de chegada. */
export function orderQueue(entries: QueueEntry[], levelOf: (e: QueueEntry) => number): QueueEntry[] {
  return [...entries].sort((a, b) => {
    const pa = a.isPriority ? levelOf(a) : 0;
    const pb = b.isPriority ? levelOf(b) : 0;
    return pb - pa || a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id;
  });
}

export function buildQueueView(myId: number, waiting: QueueEntry[], levelOf: (e: QueueEntry) => number): QueueView {
  const ordered = orderQueue(waiting, levelOf);
  const index = ordered.findIndex((e) => e.id === myId);
  if (index < 0) return { ahead: 0, line: [], more: 0 };
  // Mostra as últimas à frente de mim e eu; o excedente à frente vira só contagem implícita em "ahead".
  const start = Math.max(0, index - (LINE_LIMIT - 1));
  const slice = ordered.slice(start, Math.min(ordered.length, index + 1 + 2));
  return {
    ahead: index,
    line: slice.map((e, i) => ({ position: start + i + 1, ticketNumber: e.ticketNumber, mine: e.id === myId })),
    more: ordered.length - (start + slice.length),
  };
}
