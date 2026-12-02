/**
 * Cálculo de horários da Captação (funções puras, sem I/O). Slots não são materializados:
 * saem das regras da agenda a cada consulta; o banco só guarda agendamentos.
 *
 * Regras de negócio:
 * - Regras DATE de um dia sobrescrevem todas as WEEKLY daquele dia.
 * - Blocos de `slotIntervalMinutes` (sempre da regra; a agenda não tem intervalo próprio) dentro de [startTime, endTime); o último bloco precisa caber inteiro.
 * - Bloqueio sem horário fecha o dia; com horário remove os blocos que intersectam a faixa.
 * - Janela: início >= agora + minAdvanceMinutes, e data <= hoje (no fuso da agenda) + maxAdvanceDays. Agenda de CAMPANHA:
 *   interseção também com o período da campanha (`campaignWindow`, datas locais; campanha não ACTIVE = janela fechada).
 * - Vagas restantes = min(vagas do bloco - ocupadas no bloco, vagas do dia - ocupadas no dia).
 * - Horários são de parede no fuso da agenda (Intl). Em mudança de horário (DST), hora inexistente
 *   é pulada e hora ambígua usa a primeira ocorrência.
 */
import { timeToMinutes } from "../domain/captacao.ts";
import type { BookingWindow } from "../domain/captacaoCampanha.ts";

export type SlotAgendaConfig = {
  timezone: string;
  slotCapacity: number;
  dailyCapacity: number | null;
  minAdvanceMinutes: number;
  maxAdvanceDays: number;
  /** Janela imposta pela campanha vinculada (shared/captacaoCampanha.campaignBookingWindow); ausente/null = sem campanha. */
  campaignWindow?: BookingWindow | null;
};

/** Datas aceitam "YYYY-MM-DD" ou Date (colunas @db.Date chegam do Prisma como meia-noite UTC). */
export type DateLike = string | Date;

export type SlotRule = {
  kind: "WEEKLY" | "DATE" | string;
  weekday?: number | null;
  date?: DateLike | null;
  startTime: string;
  endTime: string;
  /** Obrigatório: o intervalo de bloco vive só na regra. */
  slotIntervalMinutes: number;
  slotCapacity?: number | null;
  dailyCapacity?: number | null;
};

export type SlotBlock = { date: DateLike; startTime?: string | null; endTime?: string | null };

/** Agendamentos ativos (status AGENDADO) que ocupam vaga. */
export type SlotBooking = { slotStart: Date };

export type Slot = {
  start: Date;
  end: Date;
  /** Data local (fuso da agenda). */
  date: string;
  /** "HH:MM" local. */
  time: string;
  capacity: number;
};

export type AvailableSlot = Omit<Slot, "start" | "end"> & {
  start: string;
  end: string;
  booked: number;
  remaining: number;
};

export type DayAvailability = {
  date: string;
  dailyCapacity: number | null;
  dailyBooked: number;
  slots: AvailableSlot[];
};

export type AvailabilityInput = {
  config: SlotAgendaConfig;
  rules: SlotRule[];
  blocks: SlotBlock[];
  bookings: SlotBooking[];
  now: Date;
};

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

// ─── Fuso horário ───────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const pad = (n: number) => String(n).padStart(2, "0");

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

function localParts(instant: Date, timeZone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatterFor(timeZone).formatToParts(instant)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_INDEX[parts.weekday],
  };
}

/** Data e hora de parede de um instante no fuso. */
export function toLocal(instant: Date, timeZone: string): { date: string; time: string; weekday: number } {
  const p = localParts(instant, timeZone);
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}`, weekday: p.weekday };
}

/** Deslocamento (ms) do fuso em relação ao UTC naquele instante. */
function offsetMs(instantMs: number, timeZone: string): number {
  const p = localParts(new Date(instantMs), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * Converte data+hora de parede no fuso para o instante UTC.
 * Retorna null se a hora não existe naquele dia (salto de DST). Hora ambígua -> primeira ocorrência.
 */
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date | null {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wallAsUtc = Date.UTC(y, m - 1, d, hh, mm);
  const first = offsetMs(wallAsUtc, timeZone);
  let instant = wallAsUtc - first;
  const second = offsetMs(instant, timeZone);
  if (second !== first) instant = wallAsUtc - second;
  const back = toLocal(new Date(instant), timeZone);
  return back.date === date && back.time === time ? new Date(instant) : null;
}

// ─── Datas ──────────────────────────────────────────────────────────────────

export function toDateKey(value: DateLike): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

export function addDays(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function weekdayOf(dateKey: string): number {
  return new Date(`${dateKey}T00:00:00Z`).getUTCDay();
}

const minutesToTime = (min: number) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

// ─── Regras e blocos ────────────────────────────────────────────────────────

/** Regras que valem para a data: as DATE do dia, se houver; senão as WEEKLY do dia da semana. */
export function rulesForDate(rules: SlotRule[], dateKey: string): SlotRule[] {
  const specific = rules.filter((r) => r.kind === "DATE" && r.date != null && toDateKey(r.date) === dateKey);
  if (specific.length) return specific;
  const weekday = weekdayOf(dateKey);
  return rules.filter((r) => r.kind === "WEEKLY" && r.weekday === weekday);
}

/** Vagas do dia: menor override das regras aplicadas; sem override, a da agenda (null = sem limite diário). */
export function dailyCapacityFor(config: SlotAgendaConfig, dayRules: SlotRule[]): number | null {
  const overrides = dayRules.map((r) => r.dailyCapacity).filter((v): v is number => v != null);
  return overrides.length ? Math.min(...overrides) : config.dailyCapacity;
}

function isBlocked(startMin: number, endMin: number, dayBlocks: SlotBlock[]): boolean {
  return dayBlocks.some((b) => {
    if (b.startTime == null || b.endTime == null) return true;
    return startMin < timeToMinutes(b.endTime) && timeToMinutes(b.startTime) < endMin;
  });
}

/** Blocos de um dia (antes de janela de antecedência e de ocupação), ordenados e sem duplicatas. */
export function generateDaySlots(config: SlotAgendaConfig, rules: SlotRule[], blocks: SlotBlock[], dateKey: string): Slot[] {
  const dayBlocks = blocks.filter((b) => toDateKey(b.date) === dateKey);
  const slots = new Map<number, Slot>();

  for (const rule of rulesForDate(rules, dateKey)) {
    const interval = rule.slotIntervalMinutes;
    const capacity = rule.slotCapacity ?? config.slotCapacity;
    if (!(interval > 0) || !(capacity > 0)) continue;
    const ruleEnd = timeToMinutes(rule.endTime);

    for (let t = timeToMinutes(rule.startTime); t + interval <= ruleEnd; t += interval) {
      if (isBlocked(t, t + interval, dayBlocks)) continue;
      const time = minutesToTime(t);
      const start = zonedTimeToUtc(dateKey, time, config.timezone);
      if (!start || slots.has(start.getTime())) continue;
      slots.set(start.getTime(), {
        start,
        end: new Date(start.getTime() + interval * MINUTE_MS),
        date: dateKey,
        time,
        capacity,
      });
    }
  }

  return [...slots.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
}

// ─── Disponibilidade ────────────────────────────────────────────────────────

/** Primeiro e último dia reserváveis (fuso da agenda): interseção de hoje..+maxAdvanceDays com a janela da campanha. */
export function bookingWindow(config: SlotAgendaConfig, now: Date): { firstDate: string; lastDate: string; earliestStart: Date } {
  const today = toLocal(now, config.timezone).date;
  const lastByAdvance = addDays(today, config.maxAdvanceDays);
  const campaign = config.campaignWindow;
  return {
    firstDate: campaign && campaign.from > today ? campaign.from : today,
    lastDate: campaign && campaign.to < lastByAdvance ? campaign.to : lastByAdvance,
    earliestStart: new Date(now.getTime() + config.minAdvanceMinutes * MINUTE_MS),
  };
}

function countBookings(bookings: SlotBooking[], timeZone: string) {
  const bySlot = new Map<number, number>();
  const byDay = new Map<string, number>();
  for (const b of bookings) {
    const ms = b.slotStart.getTime();
    bySlot.set(ms, (bySlot.get(ms) ?? 0) + 1);
    const day = toLocal(b.slotStart, timeZone).date;
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }
  return { bySlot, byDay };
}

/**
 * Disponibilidade de [from, to] (datas locais, inclusive) recortada pela janela de reserva.
 * Dias sem blocos ficam de fora; blocos lotados aparecem com remaining = 0.
 */
export function computeAvailability(input: AvailabilityInput, from: string, to: string): DayAvailability[] {
  const { config, rules, blocks, bookings, now } = input;
  const window = bookingWindow(config, now);
  const start = from > window.firstDate ? from : window.firstDate;
  const end = to < window.lastDate ? to : window.lastDate;
  const { bySlot, byDay } = countBookings(bookings, config.timezone);
  const days: DayAvailability[] = [];

  for (let date = start; date <= end; date = addDays(date, 1)) {
    const slots = generateDaySlots(config, rules, blocks, date).filter((s) => s.start >= window.earliestStart);
    if (!slots.length) continue;

    const dailyCapacity = dailyCapacityFor(config, rulesForDate(rules, date));
    const dailyBooked = byDay.get(date) ?? 0;
    const dayRemaining = dailyCapacity == null ? Number.POSITIVE_INFINITY : Math.max(0, dailyCapacity - dailyBooked);

    days.push({
      date,
      dailyCapacity,
      dailyBooked,
      slots: slots.map((s) => {
        const booked = bySlot.get(s.start.getTime()) ?? 0;
        return {
          date: s.date,
          time: s.time,
          capacity: s.capacity,
          start: s.start.toISOString(),
          end: s.end.toISOString(),
          booked,
          remaining: Math.max(0, Math.min(s.capacity - booked, dayRemaining)),
        };
      }),
    });
  }
  return days;
}

export type SlotCheck =
  | { ok: true; slot: AvailableSlot }
  | { ok: false; reason: "INVALID_SLOT" | "SLOT_FULL" };

/** Confere se `slotStart` é um bloco válido, dentro da janela e com vaga (usado na criação do agendamento). */
export function checkSlot(input: AvailabilityInput, slotStart: Date): SlotCheck {
  if (Number.isNaN(slotStart.getTime())) return { ok: false, reason: "INVALID_SLOT" };
  const date = toLocal(slotStart, input.config.timezone).date;
  const day = computeAvailability(input, date, date)[0];
  const slot = day?.slots.find((s) => s.start === slotStart.toISOString());
  if (!slot) return { ok: false, reason: "INVALID_SLOT" };
  return slot.remaining > 0 ? { ok: true, slot } : { ok: false, reason: "SLOT_FULL" };
}
