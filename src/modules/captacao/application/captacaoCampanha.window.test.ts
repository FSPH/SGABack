import { describe, it, expect, vi } from "vitest";
import { NOW, agendaRow } from "../../../test/captacaoFixtures.ts";
import { campaignBookingWindow } from "../domain/captacaoCampanha.ts";
import { checkSlot, computeAvailability, type AvailabilityInput } from "./captacaoSlots.ts";

vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => ({}) }));
const { offerProblems, scheduleInput, toPublicCampaign } = await import("./captacaoBooking.ts");

// NOW = segunda 02/11/2026 09:00 em São Paulo. Regras: todo dia 08:00-10:00, blocos de 60 min, 1 vaga.
const weekly = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
  kind: "WEEKLY",
  weekday,
  startTime: "08:00",
  endTime: "10:00",
  slotIntervalMinutes: 60,
}));

const input = (campaignWindow: AvailabilityInput["config"]["campaignWindow"], maxAdvanceDays = 30): AvailabilityInput => ({
  config: {
    timezone: "America/Sao_Paulo",
    slotCapacity: 1,
    dailyCapacity: null,
    minAdvanceMinutes: 0,
    maxAdvanceDays,
    campaignWindow,
  },
  rules: weekly,
  blocks: [],
  bookings: [],
  now: NOW,
});

const dates = (i: AvailabilityInput, from = "2026-11-01", to = "2026-12-31") => computeAvailability(i, from, to).map((d) => d.date);

describe("janela efetiva = interseção de regras da agenda, campanha e maxAdvanceDays", () => {
  it("sem campanha: o comportamento é o de sempre (hoje .. hoje + maxAdvanceDays)", () => {
    const d = dates(input(null, 5));
    expect(d[0]).toBe("2026-11-02");
    expect(d.at(-1)).toBe("2026-11-07");
    expect(dates(input(undefined, 5))).toEqual(d);
  });

  it("campanha dentro de maxAdvanceDays recorta início e fim", () => {
    const d = dates(input({ from: "2026-11-04", to: "2026-11-06" }));
    expect(d).toEqual(["2026-11-04", "2026-11-05", "2026-11-06"]);
  });

  it("campanha que termina depois de maxAdvanceDays: vale o menor fim (maxAdvanceDays)", () => {
    const d = dates(input({ from: "2026-11-01", to: "2026-12-31" }, 3));
    expect(d.at(-1)).toBe("2026-11-05");
  });

  it("campanha que ainda não começou: nada antes de startsOn", () => {
    const d = dates(input({ from: "2026-11-20", to: "2026-11-22" }));
    expect(d).toEqual(["2026-11-20", "2026-11-21", "2026-11-22"]);
  });

  it("campanha que já terminou ou não é ACTIVE: sem nenhum horário", () => {
    expect(dates(input({ from: "2026-10-01", to: "2026-10-31" }))).toEqual([]);
    for (const status of ["DRAFT", "PAUSED", "ENDED", "CANCELLED"]) {
      const window = campaignBookingWindow({ status, startsOn: "2026-11-01", endsOn: "2026-11-30" });
      expect(dates(input(window)), status).toEqual([]);
    }
  });

  it("checkSlot (usado pelo POST) recusa horário fora da janela da campanha e aceita dentro", () => {
    const win = { from: "2026-11-04", to: "2026-11-04" };
    expect(checkSlot(input(win), new Date("2026-11-03T11:00:00Z")).ok).toBe(false); // 03/11 08:00 local, fora
    expect(checkSlot(input(win), new Date("2026-11-04T11:00:00Z")).ok).toBe(true);
    expect(checkSlot(input(win), new Date("2026-11-05T11:00:00Z")).ok).toBe(false);
  });

  it("as datas da campanha são locais da AGENDA (fuso): 03/11 23:00 em São Paulo ainda é dia 03", () => {
    const win = { from: "2026-11-03", to: "2026-11-03" };
    const i = input(win);
    i.rules = [{ kind: "WEEKLY", weekday: 2, startTime: "23:00", endTime: "23:59", slotIntervalMinutes: 30 }];
    // 23:00 local = 02:00Z do dia 04 em UTC, mas é dia 03 no fuso da agenda
    expect(checkSlot(i, new Date("2026-11-04T02:00:00Z")).ok).toBe(true);
  });
});

describe("scheduleInput aplica a campanha da agenda (disponibilidade pública, preview e POST usam o mesmo caminho)", () => {
  it("agenda de campanha ACTIVE: janela [startsOn, endsOn]; PAUSED: fechada; avulsa: nula", () => {
    const active = agendaRow({ campanha: { name: "C", publicText: null, status: "ACTIVE", startsOn: new Date("2026-11-04T00:00:00Z"), endsOn: new Date("2026-11-06T00:00:00Z") } });
    expect(scheduleInput(active as any, [], NOW).config.campaignWindow).toEqual({ from: "2026-11-04", to: "2026-11-06" });
    const paused = agendaRow({ campanha: { name: "C", publicText: null, status: "PAUSED", startsOn: "2026-11-04", endsOn: "2026-11-06" } });
    expect(computeAvailability(scheduleInput(paused as any, [], NOW), "2026-11-01", "2026-12-31")).toEqual([]);
    expect(scheduleInput(agendaRow() as any, [], NOW).config.campaignWindow).toBeNull();
    expect(computeAvailability(scheduleInput(active as any, [], NOW), "2026-11-01", "2026-12-31").map((d) => d.date)).toEqual([
      "2026-11-04",
      "2026-11-05",
      "2026-11-06",
    ]);
  });
});

describe("offerProblems: a campanha também tira a agenda da vitrine/página (404 fail-closed)", () => {
  const consent = { privacyNotice: "x".repeat(300), healthConsentText: "h".repeat(30), guardianConsentText: "g".repeat(30) };
  const base = { id: 1, status: "ACTIVE", publishedQuestionnaireId: null, timezone: "America/Sao_Paulo" };
  const campanha = (over: Record<string, unknown> = {}) => ({ status: "ACTIVE", startsOn: "2026-11-01", endsOn: "2026-11-30", ...over });

  it("agenda avulsa e campanha ACTIVE no período: oferecida", () => {
    expect(offerProblems(base, consent, NOW)).toEqual([]);
    expect(offerProblems({ ...base, campanha: campanha() }, consent, NOW)).toEqual([]);
  });

  it("campanha pausada/encerrada/cancelada/rascunho: 'campaign'", () => {
    for (const status of ["PAUSED", "ENDED", "CANCELLED", "DRAFT"]) {
      expect(offerProblems({ ...base, campanha: campanha({ status }) }, consent, NOW), status).toEqual(["campaign"]);
    }
  });

  it("fora do período (antes do início e depois do fim: ENDED derivado): 'campaign'", () => {
    expect(offerProblems({ ...base, campanha: campanha({ startsOn: "2026-11-10" }) }, consent, NOW)).toEqual(["campaign"]);
    expect(offerProblems({ ...base, campanha: campanha({ endsOn: "2026-11-01" }) }, consent, NOW)).toEqual(["campaign"]);
    // último dia ainda vale
    expect(offerProblems({ ...base, campanha: campanha({ endsOn: "2026-11-02" }) }, consent, NOW)).toEqual([]);
  });

  it("a data de hoje é a do fuso da AGENDA, não a do servidor", () => {
    const lateNight = new Date("2026-11-03T01:30:00Z"); // 02/11 22:30 em São Paulo, 03/11 em UTC
    expect(offerProblems({ ...base, campanha: campanha({ endsOn: "2026-11-02" }) }, consent, lateNight)).toEqual([]);
    expect(offerProblems({ ...base, timezone: "Asia/Tokyo", campanha: campanha({ endsOn: "2026-11-02" }) }, consent, lateNight)).toEqual(["campaign"]);
  });

  it("agenda não ACTIVE segue reportando 'status' primeiro", () => {
    expect(offerProblems({ ...base, status: "DRAFT", campanha: campanha({ status: "PAUSED" }) }, consent, NOW)).toEqual(["status"]);
  });
});

describe("toPublicCampaign (whitelist)", () => {
  it("só nome, texto de divulgação e período; nada de meta, coordenação, orçamento ou notas", () => {
    const full = {
      name: "Junho Vermelho",
      publicText: "Doe sangue",
      status: "ACTIVE",
      startsOn: new Date("2026-06-01T00:00:00Z"),
      endsOn: "2026-06-30",
      goalDonors: 500,
      coordinatorName: "Ana",
      coordinatorEmail: "ana@x.example",
      budgetPlanned: 1000,
      internalNotes: "segredo",
    };
    const out = toPublicCampaign(full as any);
    expect(out).toEqual({ name: "Junho Vermelho", publicText: "Doe sangue", startsOn: "2026-06-01", endsOn: "2026-06-30" });
    expect(Object.keys(out!).sort()).toEqual(["endsOn", "name", "publicText", "startsOn"]);
    expect(toPublicCampaign(null)).toBeNull();
    expect(toPublicCampaign(undefined)).toBeNull();
  });
});
