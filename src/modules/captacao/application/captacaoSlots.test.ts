import { describe, it, expect } from "vitest";
import {
  zonedTimeToUtc,
  toLocal,
  toDateKey,
  addDays,
  weekdayOf,
  rulesForDate,
  dailyCapacityFor,
  generateDaySlots,
  bookingWindow,
  computeAvailability,
  checkSlot,
  type SlotAgendaConfig,
  type SlotRule,
  type AvailabilityInput,
} from "./captacaoSlots.ts";

// 2026-10-29 é quinta-feira (weekday 4). São Paulo = UTC-3 (sem horário de verão desde 2019).
const THU = "2026-10-29";
const config: SlotAgendaConfig = {
  timezone: "America/Sao_Paulo",
  slotCapacity: 3,
  dailyCapacity: null,
  minAdvanceMinutes: 0,
  maxAdvanceDays: 30,
};
/** O intervalo vive só na regra (obrigatório). */
const weeklyThu: SlotRule = { kind: "WEEKLY", weekday: 4, startTime: "08:00", endTime: "10:00", slotIntervalMinutes: 30 };
const earlyNow = new Date("2026-10-29T03:00:00Z"); // 00:00 local do dia 29

const input = (over: Partial<AvailabilityInput> = {}): AvailabilityInput => ({
  config,
  rules: [weeklyThu],
  blocks: [],
  bookings: [],
  now: earlyNow,
  ...over,
});
const times = (slots: { time: string }[]) => slots.map((s) => s.time);
const at = (iso: string) => ({ slotStart: new Date(iso) });

describe("fuso horário", () => {
  it("converte horário de parede de São Paulo para UTC e volta", () => {
    expect(zonedTimeToUtc(THU, "08:00", "America/Sao_Paulo")?.toISOString()).toBe("2026-10-29T11:00:00.000Z");
    expect(toLocal(new Date("2026-10-29T11:00:00Z"), "America/Sao_Paulo")).toEqual({ date: THU, time: "08:00", weekday: 4 });
  });

  it("virada de dia: 23:30 local ainda é o dia anterior em UTC+0", () => {
    expect(zonedTimeToUtc(THU, "23:30", "America/Sao_Paulo")?.toISOString()).toBe("2026-10-30T02:30:00.000Z");
    expect(toLocal(new Date("2026-10-30T02:30:00Z"), "America/Sao_Paulo").date).toBe(THU);
  });

  it("DST (New York): hora inexistente vira null; hora ambígua usa a primeira ocorrência", () => {
    expect(zonedTimeToUtc("2026-03-08", "02:30", "America/New_York")).toBeNull();
    expect(zonedTimeToUtc("2026-03-08", "03:00", "America/New_York")?.toISOString()).toBe("2026-03-08T07:00:00.000Z");
    expect(zonedTimeToUtc("2026-11-01", "01:30", "America/New_York")?.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(zonedTimeToUtc("2026-11-01", "02:00", "America/New_York")?.toISOString()).toBe("2026-11-01T07:00:00.000Z");
  });

  it("fuso positivo (Tóquio) cruza o dia para trás em UTC", () => {
    expect(zonedTimeToUtc("2026-10-29", "08:00", "Asia/Tokyo")?.toISOString()).toBe("2026-10-28T23:00:00.000Z");
  });
});

describe("helpers de data", () => {
  it("toDateKey aceita string e Date @db.Date (meia-noite UTC)", () => {
    expect(toDateKey("2026-10-29")).toBe(THU);
    expect(toDateKey("2026-10-29T00:00:00.000Z")).toBe(THU);
    expect(toDateKey(new Date("2026-10-29T00:00:00Z"))).toBe(THU);
  });

  it("addDays atravessa mês/ano; weekdayOf", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(weekdayOf(THU)).toBe(4);
    expect(weekdayOf("2026-11-01")).toBe(0);
  });
});

describe("rulesForDate / dailyCapacityFor", () => {
  const dateRule: SlotRule = { kind: "DATE", date: THU, startTime: "14:00", endTime: "15:00", slotIntervalMinutes: 30 };

  it("regra DATE sobrescreve todas as WEEKLY do dia", () => {
    const rules = [weeklyThu, { ...weeklyThu, startTime: "13:00", endTime: "14:00" }, dateRule];
    expect(rulesForDate(rules, THU)).toEqual([dateRule]);
    expect(rulesForDate(rules, "2026-11-05")).toHaveLength(2);
    expect(rulesForDate(rules, "2026-10-30")).toEqual([]);
  });

  it("regra DATE vinda do Prisma (Date) também sobrescreve", () => {
    const fromDb: SlotRule = { ...dateRule, date: new Date("2026-10-29T00:00:00Z") };
    expect(rulesForDate([weeklyThu, fromDb], THU)).toEqual([fromDb]);
  });

  it("vagas do dia: menor override; senão a da agenda", () => {
    expect(dailyCapacityFor(config, [weeklyThu])).toBeNull();
    expect(dailyCapacityFor({ ...config, dailyCapacity: 20 }, [weeklyThu])).toBe(20);
    expect(dailyCapacityFor({ ...config, dailyCapacity: 20 }, [{ ...weeklyThu, dailyCapacity: 8 }, { ...weeklyThu, dailyCapacity: 5 }])).toBe(5);
  });
});

describe("generateDaySlots", () => {
  it("gera blocos do intervalo em horário local, com fim e capacidade", () => {
    const slots = generateDaySlots(config, [weeklyThu], [], THU);
    expect(times(slots)).toEqual(["08:00", "08:30", "09:00", "09:30"]);
    expect(slots[0].start.toISOString()).toBe("2026-10-29T11:00:00.000Z");
    expect(slots[0].end.toISOString()).toBe("2026-10-29T11:30:00.000Z");
    expect(slots.every((s) => s.capacity === 3 && s.date === THU)).toBe(true);
  });

  it("último bloco precisa caber inteiro na janela", () => {
    const slots = generateDaySlots(config, [{ ...weeklyThu, endTime: "09:45" }], [], THU);
    expect(times(slots)).toEqual(["08:00", "08:30", "09:00"]);
  });

  it("janela menor que o intervalo não gera bloco", () => {
    expect(generateDaySlots(config, [{ ...weeklyThu, endTime: "08:20" }], [], THU)).toEqual([]);
  });

  it("cada regra usa o PRÓPRIO intervalo (a agenda não tem intervalo) e a capacidade da regra", () => {
    const slots = generateDaySlots(config, [{ ...weeklyThu, slotIntervalMinutes: 60, slotCapacity: 10 }], [], THU);
    expect(times(slots)).toEqual(["08:00", "09:00"]);
    expect(slots[0].capacity).toBe(10);
  });

  it("várias janelas no dia ficam ordenadas e sem duplicatas", () => {
    const rules = [
      { ...weeklyThu, startTime: "13:00", endTime: "14:00" },
      weeklyThu,
      { ...weeklyThu, startTime: "09:00", endTime: "10:00" },
    ];
    expect(times(generateDaySlots(config, rules, [], THU))).toEqual(["08:00", "08:30", "09:00", "09:30", "13:00", "13:30"]);
  });

  it("ignora regra com capacidade/intervalo inválidos (defensivo)", () => {
    expect(generateDaySlots(config, [{ ...weeklyThu, slotCapacity: 0 }], [], THU)).toEqual([]);
    expect(generateDaySlots(config, [{ ...weeklyThu, slotIntervalMinutes: 0 }], [], THU)).toEqual([]);
  });

  it("bloqueio de dia inteiro fecha o dia; outro dia segue aberto", () => {
    expect(generateDaySlots(config, [weeklyThu], [{ date: THU }], THU)).toEqual([]);
    expect(generateDaySlots(config, [weeklyThu], [{ date: new Date("2026-10-29T00:00:00Z"), startTime: null, endTime: null }], THU)).toEqual([]);
    expect(generateDaySlots(config, [weeklyThu], [{ date: THU }], "2026-11-05")).toHaveLength(4);
  });

  it("bloqueio parcial remove só os blocos que intersectam a faixa", () => {
    expect(times(generateDaySlots(config, [weeklyThu], [{ date: THU, startTime: "08:30", endTime: "09:00" }], THU))).toEqual(["08:00", "09:00", "09:30"]);
    expect(times(generateDaySlots(config, [weeklyThu], [{ date: THU, startTime: "08:15", endTime: "08:45" }], THU))).toEqual(["09:00", "09:30"]);
  });

  it("DST spring forward: pula as horas inexistentes", () => {
    const ny = { ...config, timezone: "America/New_York" };
    const slots = generateDaySlots(ny, [{ kind: "DATE", date: "2026-03-08", startTime: "01:00", endTime: "04:00", slotIntervalMinutes: 30 }], [], "2026-03-08");
    expect(times(slots)).toEqual(["01:00", "01:30", "03:00", "03:30"]);
    expect(slots.map((s) => s.start.toISOString())).toEqual([
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T06:30:00.000Z",
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T07:30:00.000Z",
    ]);
  });

  it("DST fall back: hora repetida gera um bloco só (primeira ocorrência)", () => {
    const ny = { ...config, timezone: "America/New_York" };
    const slots = generateDaySlots(ny, [{ kind: "DATE", date: "2026-11-01", startTime: "00:30", endTime: "02:30", slotIntervalMinutes: 30 }], [], "2026-11-01");
    expect(times(slots)).toEqual(["00:30", "01:00", "01:30", "02:00"]);
    expect(slots.map((s) => s.start.toISOString())).toEqual([
      "2026-11-01T04:30:00.000Z",
      "2026-11-01T05:00:00.000Z",
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T07:00:00.000Z",
    ]);
  });
});

describe("bookingWindow", () => {
  it("'hoje' é a data local da agenda, não a UTC", () => {
    const w = bookingWindow({ ...config, maxAdvanceDays: 1, minAdvanceMinutes: 90 }, new Date("2026-10-30T02:30:00Z"));
    expect(w.firstDate).toBe(THU);
    expect(w.lastDate).toBe("2026-10-30");
    expect(w.earliestStart.toISOString()).toBe("2026-10-30T04:00:00.000Z");
  });
});

describe("computeAvailability", () => {
  it("lista dias com blocos e vagas cheias quando não há ocupação", () => {
    const days = computeAvailability(input(), THU, "2026-11-05");
    expect(days.map((d) => d.date)).toEqual([THU, "2026-11-05"]);
    expect(days[0]).toMatchObject({ dailyCapacity: null, dailyBooked: 0 });
    expect(days[0].slots[0]).toEqual({
      date: THU,
      time: "08:00",
      capacity: 3,
      start: "2026-10-29T11:00:00.000Z",
      end: "2026-10-29T11:30:00.000Z",
      booked: 0,
      remaining: 3,
    });
  });

  it("antecedência mínima remove blocos próximos demais", () => {
    const now = new Date("2026-10-29T11:10:00Z"); // 08:10 local
    const days = computeAvailability(input({ now, config: { ...config, minAdvanceMinutes: 60 } }), THU, THU);
    expect(times(days[0].slots)).toEqual(["09:30"]);
  });

  it("bloco já iniciado/passado não aparece; dia sem blocos restantes é omitido", () => {
    const now = new Date("2026-10-29T12:31:00Z"); // 09:31 local
    expect(computeAvailability(input({ now }), THU, THU)).toEqual([]);
    const now2 = new Date("2026-10-29T12:30:00Z"); // exatamente 09:30 local: ainda reservável
    expect(times(computeAvailability(input({ now: now2 }), THU, THU)[0].slots)).toEqual(["09:30"]);
  });

  it("janela máxima e passado recortam o intervalo pedido", () => {
    const days = computeAvailability(input({ config: { ...config, maxAdvanceDays: 7 } }), "2026-10-01", "2026-12-31");
    expect(days.map((d) => d.date)).toEqual([THU, "2026-11-05"]);
  });

  it("from > to devolve vazio", () => {
    expect(computeAvailability(input(), "2026-11-05", THU)).toEqual([]);
  });

  it("vagas do bloco descontam ocupação e nunca ficam negativas", () => {
    const bookings = [at("2026-10-29T11:00:00Z"), at("2026-10-29T11:00:00Z"), at("2026-10-29T11:30:00Z")];
    const [day] = computeAvailability(input({ bookings }), THU, THU);
    expect(day.slots.map((s) => [s.time, s.booked, s.remaining])).toEqual([
      ["08:00", 2, 1],
      ["08:30", 1, 2],
      ["09:00", 0, 3],
      ["09:30", 0, 3],
    ]);
    const over = Array.from({ length: 5 }, () => at("2026-10-29T11:00:00Z"));
    expect(computeAvailability(input({ bookings: over }), THU, THU)[0].slots[0].remaining).toBe(0);
  });

  it("dailyCapacity menor que a soma dos blocos limita todos os blocos do dia", () => {
    // 4 blocos x 3 vagas = 12; o dia só comporta 5.
    const cfg = { ...config, dailyCapacity: 5 };
    const bookings = [
      at("2026-10-29T11:00:00Z"),
      at("2026-10-29T11:00:00Z"),
      at("2026-10-29T11:00:00Z"),
      at("2026-10-29T11:30:00Z"),
    ];
    const [day] = computeAvailability(input({ config: cfg, bookings }), THU, THU);
    expect(day).toMatchObject({ dailyCapacity: 5, dailyBooked: 4 });
    expect(day.slots.map((s) => s.remaining)).toEqual([0, 1, 1, 1]);

    const [full] = computeAvailability(input({ config: cfg, bookings: [...bookings, at("2026-10-29T12:00:00Z")] }), THU, THU);
    expect(full.slots.every((s) => s.remaining === 0)).toBe(true);
  });

  it("ocupação do dia usa a data local (agendamento 23:00 local conta no dia certo)", () => {
    const rules: SlotRule[] = [{ kind: "DATE", date: THU, startTime: "22:00", endTime: "23:59", slotIntervalMinutes: 30 }];
    const cfg = { ...config, dailyCapacity: 2 };
    const bookings = [
      at("2026-10-30T01:00:00Z"), // 22:00 local do dia 29
      at("2026-10-30T02:00:00Z"), // 23:00 local do dia 29 (já é dia 30 em UTC)
      at("2026-10-30T03:00:00Z"), // 00:00 local do dia 30: não conta no 29
    ];
    const [day] = computeAvailability(input({ rules, config: cfg, bookings }), THU, THU);
    expect(times(day.slots)).toEqual(["22:00", "22:30", "23:00"]);
    expect(day.dailyBooked).toBe(2);
    expect(day.slots.every((s) => s.remaining === 0)).toBe(true);
  });

  it("override diário da regra DATE vale só naquele dia", () => {
    const rules: SlotRule[] = [weeklyThu, { kind: "DATE", date: THU, startTime: "08:00", endTime: "10:00", slotIntervalMinutes: 30, dailyCapacity: 1 }];
    const days = computeAvailability(input({ rules, config: { ...config, dailyCapacity: 50 } }), THU, "2026-11-05");
    expect(days.map((d) => d.dailyCapacity)).toEqual([1, 50]);
    expect(days[0].slots.every((s) => s.remaining === 1)).toBe(true);
  });
});

describe("checkSlot", () => {
  it("aceita bloco válido com vaga", () => {
    const r = checkSlot(input(), new Date("2026-10-29T11:30:00Z"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.slot).toMatchObject({ time: "08:30", remaining: 3 });
  });

  it("SLOT_FULL quando o bloco ou o dia lotou", () => {
    const bookings = Array.from({ length: 3 }, () => at("2026-10-29T11:00:00Z"));
    expect(checkSlot(input({ bookings }), new Date("2026-10-29T11:00:00Z"))).toEqual({ ok: false, reason: "SLOT_FULL" });
    const day = input({ config: { ...config, dailyCapacity: 1 }, bookings: [at("2026-10-29T11:00:00Z")] });
    expect(checkSlot(day, new Date("2026-10-29T12:00:00Z"))).toEqual({ ok: false, reason: "SLOT_FULL" });
  });

  it("INVALID_SLOT para horário desalinhado, bloqueado, fora da janela ou data inválida", () => {
    expect(checkSlot(input(), new Date("2026-10-29T11:15:00Z"))).toEqual({ ok: false, reason: "INVALID_SLOT" });
    expect(checkSlot(input({ blocks: [{ date: THU }] }), new Date("2026-10-29T11:00:00Z"))).toEqual({ ok: false, reason: "INVALID_SLOT" });
    expect(checkSlot(input({ config: { ...config, maxAdvanceDays: 1 } }), new Date("2026-11-05T11:00:00Z"))).toEqual({ ok: false, reason: "INVALID_SLOT" });
    expect(checkSlot(input(), new Date("2026-10-30T11:00:00Z"))).toEqual({ ok: false, reason: "INVALID_SLOT" });
    expect(checkSlot(input(), new Date("lixo"))).toEqual({ ok: false, reason: "INVALID_SLOT" });
  });
});
