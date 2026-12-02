import { describe, it, expect, vi } from "vitest";

const count = vi.fn();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => ({ captacaoAgendamento: { count } }) }));

const { CaptacaoCampanhaModel } = await import("./CaptacaoCampanha.ts");

type Row = { agendaId: number; status: string; slotDate: Date; confirmExpiresAt: Date | null };
const NOW = new Date("2026-11-02T12:00:00Z");
const STARTS = new Date("2026-11-01T00:00:00Z");
const ENDS = new Date("2026-11-30T00:00:00Z");
const d = (s: string) => new Date(`${s}T00:00:00Z`);

/** Avaliador mínimo do `where` gerado (agendaId + AND[holding OR, slotDate fora OR]), para testar a SEMÂNTICA e não o formato. */
function matches(r: Row, where: any): boolean {
  if (where.agendaId !== r.agendaId) return false;
  const [holding, outside] = where.AND;
  const holds = holding.OR.some((c: any) =>
    c.confirmExpiresAt ? r.status === c.status && r.confirmExpiresAt !== null && r.confirmExpiresAt > c.confirmExpiresAt.gt : r.status === c.status,
  );
  const out = outside.OR.some((c: any) => (c.slotDate.lt ? r.slotDate < c.slotDate.lt : r.slotDate > c.slotDate.gt));
  return holds && out;
}

async function countOver(rows: Row[], agendaId = 5) {
  count.mockReset();
  count.mockImplementation(async ({ where }: any) => rows.filter((r) => matches(r, where)).length);
  return CaptacaoCampanhaModel.countAgendaHoldingOutside(agendaId, STARTS, ENDS, NOW);
}

const row = (over: Partial<Row>): Row => ({ agendaId: 5, status: "AGENDADO", slotDate: d("2026-11-15"), confirmExpiresAt: null, ...over });

describe("CaptacaoCampanhaModel.countAgendaHoldingOutside (semântica)", () => {
  it("bordas inclusivas: slotDate == startsOn e == endsOn NÃO estão fora; um dia antes/depois estão", async () => {
    expect(await countOver([row({ slotDate: STARTS }), row({ slotDate: ENDS })])).toBe(0);
    expect(await countOver([row({ slotDate: d("2026-10-31") })])).toBe(1);
    expect(await countOver([row({ slotDate: d("2026-12-01") })])).toBe(1);
  });

  it("só retém vaga AGENDADO e PENDENTE no prazo; CANCELADO, COMPARECEU, FALTOU e pendente vencido não bloqueiam", async () => {
    const outside = d("2026-12-10");
    const rows = [
      row({ status: "AGENDADO", slotDate: outside }),
      row({ status: "PENDENTE_CONFIRMACAO", slotDate: outside, confirmExpiresAt: new Date("2026-11-02T12:00:01Z") }),
      row({ status: "PENDENTE_CONFIRMACAO", slotDate: outside, confirmExpiresAt: NOW }), // prazo == agora: já venceu (gt estrito)
      row({ status: "PENDENTE_CONFIRMACAO", slotDate: outside, confirmExpiresAt: new Date("2026-11-01T00:00:00Z") }),
      row({ status: "CANCELADO", slotDate: outside }),
      row({ status: "COMPARECEU", slotDate: outside }),
      row({ status: "FALTOU", slotDate: outside }),
    ];
    expect(await countOver(rows)).toBe(2);
  });

  it("escopo: só a agenda informada (outras agendas fora do período não contam)", async () => {
    expect(await countOver([row({ agendaId: 6, slotDate: d("2027-01-01") })], 5)).toBe(0);
  });

  it("agendamentos dentro do período não contam, mesmo AGENDADO", async () => {
    expect(await countOver([row({ slotDate: d("2026-11-15") })])).toBe(0);
  });
});
