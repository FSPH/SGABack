/**
 * Escopo do painel de TV (regras puras). Salas escolhidas em algum painel são "exclusivas" dele: um painel SEM salas (só serviços ou
 * só unidade) continua mostrando as salas dos serviços, menos as que pertencem a outro painel. Painel COM salas não muda: só as dele.
 */

/**
 * Filtro de ticket (Prisma) que tira quem está numa sala exclusiva de outro painel. Ticket sem sala continua valendo.
 * Sem salas exclusivas não filtra nada. Vem dentro de AND para não colidir com outro OR do chamador.
 */
export function foraDeSalasExclusivas(salasExclusivas: readonly number[]): { AND?: Array<{ OR: Array<{ roomId: null } | { roomId: { notIn: number[] } }> }> } {
  if (salasExclusivas.length === 0) return {};
  return { AND: [{ OR: [{ roomId: null }, { roomId: { notIn: [...salasExclusivas] } }] }] };
}

export interface PassoComSalas {
  workflowId: number;
  stepOrder: number;
  roomIds: readonly number[];
}

/**
 * workflowId -> etapas cujas salas são TODAS exclusivas de outros painéis. Quem espera nessa etapa não é "próxima senha" deste painel
 * (etapa com sala não exclusiva continua valendo: o painel pode estar atendendo por ela).
 */
export function etapasExclusivas(passos: readonly PassoComSalas[], salasExclusivas: ReadonlySet<number>): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const p of passos) {
    if (p.roomIds.length === 0 || !p.roomIds.every((r) => salasExclusivas.has(r))) continue;
    const etapas = out.get(p.workflowId) ?? new Set<number>();
    etapas.add(p.stepOrder);
    out.set(p.workflowId, etapas);
  }
  return out;
}
