import { vi } from "vitest";

/** Delegate genérico com as operações usadas pelos models (unit/service/captacao*). */
function crud() {
  return {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    // Como o Prisma devolve: { count }. Testes sobrescrevem quando importa.
    updateMany: vi.fn(async () => ({ count: 0 })),
    upsert: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  };
}

/**
 * Cria um mock mínimo do client Prisma usado pelos models/controllers.
 * `$transaction` executa o callback passando o próprio mock como `tx`,
 * assim os testes podem configurar as mesmas fns (room.*, roomOccupancy.*)
 * independente de estarem "dentro" ou "fora" da transação.
 */
export function createPrismaMock() {
  const mock: any = {
    room: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    roomOccupancy: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      delete: vi.fn(),
    },
    ticket: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
    ticketEvent: {
      create: vi.fn(),
      findMany: vi.fn(),
    },
    operatorDirectory: {
      upsert: vi.fn(),
    },
    roomCancelReason: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    unit: crud(),
    service: crud(),
    captacaoAgenda: crud(),
    captacaoAgendaRegra: crud(),
    captacaoBloqueio: crud(),
    captacaoQuestionario: crud(),
    captacaoPergunta: crud(),
    captacaoOpcao: crud(),
    captacaoRegraInelegibilidade: crud(),
    captacaoAgendamento: crud(),
    captacaoResposta: crud(),
    captacaoEmailOutbox: crud(),
    // deleteMany como o Prisma devolve ({ count }): a varredura de pendentes limpa o orçamento a cada rodada
    captacaoEmailQuota: { ...crud(), deleteMany: vi.fn(async () => ({ count: 0 })) },
    captacaoConsentVersion: crud(),
    // createMany como o Prisma devolve ({ count }): a auditoria grava em quase toda rota admin
    captacaoAuditLog: { ...crud(), createMany: vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })) },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $queryRawUnsafe: vi.fn(),
    $transaction: vi.fn(async (cb: (tx: any) => any) => cb(mock)),
  };
  return mock;
}
