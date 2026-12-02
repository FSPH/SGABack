/** Geração de CSV (pt-BR): BOM, separador `;`, decimal com vírgula, escape e proteção contra CSV injection. */

export type CsvCell = string | number | boolean | null | undefined;

const BOM = "﻿";
const SEP = ";";
const INJECTION_PREFIX = /^[=+\-@\t\r]/;

/** Células de TEXTO iniciadas por = + - @ TAB CR ganham `'` na frente (Excel/Sheets não executam como fórmula). */
export function sanitizeText(text: string): string {
  return INJECTION_PREFIX.test(text) ? `'${text}` : text;
}

function escape(raw: string): string {
  return /[";\r\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

export function formatCell(value: CsvCell): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return String(value).replace(".", ",");
  }
  if (typeof value === "boolean") return value ? "sim" : "não";
  return escape(sanitizeText(value));
}

export interface CsvColumn<T> {
  header: string;
  value: (row: T) => CsvCell;
}

export interface CsvOptions {
  /** Linhas de comentário iniciadas por `# ` (período, filtros, fuso, fonte, gerado em). */
  preamble?: string[];
}

export function toCsv<T>(rows: T[], columns: CsvColumn<T>[], opts: CsvOptions = {}): string {
  const lines: string[] = [];
  for (const p of opts.preamble ?? []) lines.push(`# ${p.replace(/[\r\n]+/g, " ")}`);
  lines.push(columns.map((c) => formatCell(c.header)).join(SEP));
  for (const row of rows) lines.push(columns.map((c) => formatCell(c.value(row))).join(SEP));
  return BOM + lines.join("\r\n") + "\r\n";
}
