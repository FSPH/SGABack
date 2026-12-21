import { describe, expect, it, vi } from "vitest";
import { CaptacaoError } from "./captacaoErrors.ts";
import { agendaIndisponivel, createAgendaConvocavel, type AgendaConvocacao, type AgendasConvocacaoReader } from "./convocacaoAgenda.ts";

const agenda = (id: number, over: Partial<AgendaConvocacao> = {}): AgendaConvocacao => ({
  id,
  slug: `a-${id}`,
  name: `Agenda ${id}`,
  status: "ACTIVE",
  timezone: "America/Sao_Paulo",
  unidade: "Centro",
  campanha: null,
  ...over,
});
const campanha = (over: Partial<NonNullable<AgendaConvocacao["campanha"]>> = {}) => ({
  nome: "Inverno",
  status: "ACTIVE",
  startsOn: "2026-12-01",
  endsOn: "2026-12-21",
  bookingOpensAt: null,
  bookingClosesAt: null,
  audienceKind: "ABERTO",
  ...over,
});

function setup(agendas: AgendaConvocacao[], now = new Date("2026-12-21T12:00:00.000Z")) {
  const reader: AgendasConvocacaoReader = {
    buscar: vi.fn(async (_e: number, id: number) => agendas.find((a) => a.id === id) ?? null),
    listarAtivas: vi.fn(async () => agendas.filter((a) => a.status === "ACTIVE")),
  };
  return { reader, svc: createAgendaConvocavel({ reader, clock: { now: () => now } }) };
}

describe("createAgendaConvocavel", () => {
  it("verificar: busca na empresa pedida; null => NAO_ENCONTRADA sem consultar", async () => {
    const { reader, svc } = setup([agenda(1)]);
    expect(await svc.verificar(5, 1)).toEqual({ agenda: agenda(1), motivo: null });
    expect(reader.buscar).toHaveBeenCalledWith(5, 1);
    expect(await svc.verificar(5, null)).toEqual({ agenda: null, motivo: "NAO_ENCONTRADA" });
    expect(reader.buscar).toHaveBeenCalledTimes(1);
  });

  it("exigir: devolve a agenda convocável; senão 422 AGENDA_INDISPONIVEL com fields e motivo", async () => {
    const { svc } = setup([agenda(1), agenda(2, { status: "INACTIVE" })]);
    expect((await svc.exigir(5, 1)).id).toBe(1);
    for (const [id, motivo] of [[2, "INATIVA"], [9, "NAO_ENCONTRADA"]] as const) {
      const e = await svc.exigir(5, id).then(() => null, (x) => x);
      expect(e).toBeInstanceOf(CaptacaoError);
      expect(e).toMatchObject({ status: 422, code: "AGENDA_INDISPONIVEL", fields: { agendaId: expect.any(String) }, extra: { motivo } });
    }
  });

  it("'hoje' é o do fuso da AGENDA: 23h de 21/12 em Manaus já é 22/12 em UTC, mas a campanha que termina em 21/12 ainda vale", async () => {
    const now = new Date("2026-12-22T03:30:00.000Z"); // 23:30 de 21/12 em America/Manaus (UTC-4)
    const manaus = agenda(1, { timezone: "America/Manaus", campanha: campanha() });
    const utc = agenda(2, { timezone: "UTC", campanha: campanha() });
    const { svc } = setup([manaus, utc], now);
    expect((await svc.verificar(5, 1)).motivo).toBeNull();
    expect((await svc.verificar(5, 2)).motivo).toBe("FORA_DA_JANELA");
  });

  it("listar: só as convocáveis entre as ACTIVE da empresa", async () => {
    const { reader, svc } = setup([
      agenda(1),
      agenda(2, { campanha: campanha({ audienceKind: "FECHADO_PARCEIRO" }) }),
      agenda(3, { campanha: campanha({ status: "PAUSED" }) }),
      agenda(4, { status: "DRAFT" }),
      agenda(5, { campanha: campanha() }),
    ]);
    expect((await svc.listar(7)).map((a) => a.id)).toEqual([1, 5]);
    expect(reader.listarAtivas).toHaveBeenCalledWith(7);
  });

  it("agendaIndisponivel: corpo do 422", () => {
    const e = agendaIndisponivel("CAMPANHA_FECHADA");
    expect([e.status, e.code, e.extra]).toEqual([422, "AGENDA_INDISPONIVEL", { motivo: "CAMPANHA_FECHADA" }]);
    expect(e.fields?.agendaId).toMatch(/fechado/);
  });
});
