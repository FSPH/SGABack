import { vi } from "vitest";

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
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $queryRawUnsafe: vi.fn(),
    $transaction: vi.fn(async (cb: (tx: any) => any) => cb(mock)),
  };
  return mock;
}
