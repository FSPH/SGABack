import { describe, it, expect, vi, beforeEach } from "vitest";

const delegate = {
  findMany: vi.fn(async (_args: any) => [] as any[]),
  findFirst: vi.fn(async (_args: any) => null),
  count: vi.fn(async (_args: any) => 0),
};
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => ({ captacaoAgendamento: delegate }) }));

const { CaptacaoAgendamentoModel, activeWhere, occupyingWhere } = await import("./CaptacaoAgendamento.ts");

const NOW = new Date("2026-11-03T10:00:00Z");
type Row = { status: string; confirmExpiresAt: Date | null };

/** Avaliador mínimo do OR de status gerado (status exato, lista `in` e prazo do pendente): testa a SEMÂNTICA. */
const matches = (r: Row, where: { OR: any[] }) =>
  where.OR.some((c) => {
    const statusOk = typeof c.status === "string" ? r.status === c.status : (c.status?.in ?? []).includes(r.status);
    return statusOk && (!c.confirmExpiresAt || (r.confirmExpiresAt !== null && r.confirmExpiresAt > c.confirmExpiresAt.gt));
  });

const ROWS: Row[] = [
  { status: "AGENDADO", confirmExpiresAt: null },
  { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: new Date(NOW.getTime() + 60_000) },
  { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: NOW }, // venceu
  { status: "COMPARECEU", confirmExpiresAt: null },
  { status: "FALTOU", confirmExpiresAt: null },
  { status: "CANCELADO", confirmExpiresAt: null },
  { status: "EXPIRADO", confirmExpiresAt: null },
];
const statusesOf = (where: { OR: any[] }) => ROWS.filter((r) => matches(r, where)).map((r) => r.status);

beforeEach(() => vi.clearAllMocks());

describe("ocupação da vaga x agendamento ativo", () => {
  it("occupyingWhere: AGENDADO, pendente no prazo e COMPARECEU ocupam; FALTOU/CANCELADO/EXPIRADO/pendente vencido liberam", () => {
    expect(statusesOf(occupyingWhere(NOW))).toEqual(["AGENDADO", "PENDENTE_CONFIRMACAO", "COMPARECEU"]);
  });

  it("activeWhere: só AGENDADO e pendente no prazo (COMPARECEU não é ativo)", () => {
    expect(statusesOf(activeWhere(NOW))).toEqual(["AGENDADO", "PENDENTE_CONFIRMACAO"]);
  });

  it("activeInRange/activeInRangeBatch (grade de vagas) usam a ocupação e trazem o status", async () => {
    await CaptacaoAgendamentoModel.activeInRange(1, "2026-11-03", "2026-11-03", NOW);
    await CaptacaoAgendamentoModel.activeInRangeBatch([1, 2], "2026-11-03", "2026-11-04", NOW);
    for (const [args] of delegate.findMany.mock.calls as any[]) {
      expect(statusesOf(args.where)).toContain("COMPARECEU");
      expect(args.select).toMatchObject({ status: true, personKey: true, ipHash: true });
    }
  });

  it("regressão: teto/cancelamento em lote por IP e pessoa/dia continuam ignorando COMPARECEU", async () => {
    await CaptacaoAgendamentoModel.activeFutureByIpHash(1, "ip", NOW, 10);
    await CaptacaoAgendamentoModel.countActiveFutureByIpHash(1, "ip", NOW, 9);
    await CaptacaoAgendamentoModel.findActiveForPerson({ captacaoAgendamento: delegate } as any, 1, "pk", "2026-11-03", NOW);
    const wheres = [delegate.findMany.mock.calls[0][0], delegate.count.mock.calls[0][0], delegate.findFirst.mock.calls[0][0]].map((a: any) => a.where);
    for (const where of wheres) expect(statusesOf(where)).toEqual(["AGENDADO", "PENDENTE_CONFIRMACAO"]);
  });
});
