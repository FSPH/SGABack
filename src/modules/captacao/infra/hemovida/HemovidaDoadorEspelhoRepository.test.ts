import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

// Unitário (sem Postgres): o SQL de listar() precisa de ordem determinística. O comportamento real é coberto em hemovidaDoadorEspelho.pg.test.ts.
const prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { hemovidaDoadorEspelhoRepository: repo } = await import("./HemovidaDoadorEspelhoRepository.ts");

const sqlDe = (i = 0) => (prismaMock.$queryRaw.mock.calls[i][0] as readonly string[]).join("?").replace(/\s+/g, " ");

beforeEach(() => {
  prismaMock.$queryRaw.mockReset().mockResolvedValue([]);
});

describe("hemovidaDoadorEspelhoRepository.listar", () => {
  it("ordena por registro (PK) sem filtro: o corte pelo teto da convocação não depende da ordem física", async () => {
    await repo.listar();
    expect(sqlDe()).toMatch(/FROM "hemovida_doador_espelho" \? ORDER BY "registro"$/);
  });

  it("mantém o ORDER BY com filtros (depois do WHERE)", async () => {
    await repo.listar({ tipos: ["O-"], proximaAte: "2026-12-21", semProxima: false });
    expect(sqlDe()).toMatch(/ORDER BY "registro"$/);
  });
});
