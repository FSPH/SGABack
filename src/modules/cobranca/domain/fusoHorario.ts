/** Aritmética de dias de calendário num fuso IANA (puro; só Intl). A cobrança conta atraso em DIAS DE CALENDÁRIO no fuso (BILLING_TIMEZONE). */

interface Ymd {
  readonly y: number;
  readonly m: number;
  readonly d: number;
}

const DAY_MS = 86_400_000;

function partsOf(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(instant));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Data de calendário (no fuso) do instante. */
export function dataNoFuso(instant: Date, timeZone: string): Ymd {
  const { y, m, d } = partsOf(instant.getTime(), timeZone);
  return { y, m, d };
}

const diaNumero = ({ y, m, d }: Ymd) => Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);

/** Dias de calendário de `de` até `ate` no fuso (positivo = `ate` é depois). Ex.: 23:59 de ontem -> 00:01 de hoje = 1. */
export function diasDeCalendario(de: Date, ate: Date, timeZone: string): number {
  return diaNumero(dataNoFuso(ate, timeZone)) - diaNumero(dataNoFuso(de, timeZone));
}

function offsetMs(instant: number, timeZone: string): number {
  const p = partsOf(instant, timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(instant / 1000) * 1000;
}

/** Instante em que começa (00:00 no fuso) o dia de calendário `base` + `dias`. */
export function inicioDoDia(base: Date, dias: number, timeZone: string): Date {
  const { y, m, d } = dataNoFuso(base, timeZone);
  const guess = Date.UTC(y, m - 1, d + dias);
  let t = guess - offsetMs(guess, timeZone);
  const corrected = guess - offsetMs(t, timeZone);
  if (corrected !== t) t = corrected;
  return new Date(t);
}
