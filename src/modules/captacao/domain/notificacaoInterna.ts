/**
 * Notificações internas por e-mail (aviso de estoque sanguíneo crítico para os funcionários): regras PURAS (sem I/O).
 * Configuração (zod), variáveis do template, parser de CSV, máscara de e-mail e decisões do worker (janela de horário,
 * espera aleatória, teto por hora). Quem grava e envia fica em infra/ e application/.
 */
import { z } from "zod";
import { EmailSchema, TimeZoneSchema } from "./captacao.ts";

/** Variáveis aceitas no assunto e no corpo (`{{nome}}`). */
export const NOTIFICACAO_VARS = ["tipoSanguineo", "situacao", "quantidade", "minimo", "ideal", "detectadoEm", "nome"] as const;
export type NotificacaoVar = (typeof NOTIFICACAO_VARS)[number];

const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
// eslint-disable-next-line no-control-regex -- detectar controles é justamente o objetivo
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** Nomes `{{x}}` usados no texto que não são variáveis conhecidas. */
export function unknownNotificacaoVars(text: string): string[] {
  const unknown = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) if (!(NOTIFICACAO_VARS as readonly string[]).includes(m[1])) unknown.add(m[1]);
  return [...unknown];
}

/** Substitui `{{var}}` pelos valores; variável desconhecida fica como está (a validação a barra antes de gravar). */
export function fillNotificacaoTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(VAR_RE, (whole, name: string) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole));
}

export const templateText = (min: number, max: number, singleLine: boolean) =>
  z
    .string()
    .min(min, `Mínimo de ${min} caracteres`)
    .max(max, `Máximo de ${max} caracteres`)
    .refine((v) => !CONTROL_RE.test(v) && (!singleLine || !/[\r\n]/.test(v)), singleLine ? "Não pode ter quebra de linha" : "Contém caracteres inválidos")
    .refine((v) => unknownNotificacaoVars(v).length === 0, (v) => ({ message: `Variável desconhecida: ${unknownNotificacaoVars(v).join(", ")}` }));

export const NOTIFICACAO_LIMITS = {
  delayMaxMs: 600_000,
  batchSize: { min: 1, max: 200 },
  maxPerHour: { min: 1, max: 5000 },
  subject: { min: 3, max: 150 },
  body: { min: 3, max: 5000 },
} as const;

export const hhmm = z.string().regex(HHMM_RE, "Use o formato HH:MM");

export const NotificacaoConfigInputSchema = z
  .object({
    enabled: z.boolean(),
    delayMinMs: z.number().int().min(0).max(NOTIFICACAO_LIMITS.delayMaxMs),
    delayMaxMs: z.number().int().min(0).max(NOTIFICACAO_LIMITS.delayMaxMs),
    batchSize: z.number().int().min(NOTIFICACAO_LIMITS.batchSize.min).max(NOTIFICACAO_LIMITS.batchSize.max),
    maxPerHour: z.number().int().min(NOTIFICACAO_LIMITS.maxPerHour.min).max(NOTIFICACAO_LIMITS.maxPerHour.max),
    windowStart: hhmm,
    windowEnd: hhmm,
    timezone: TimeZoneSchema,
    subject: templateText(NOTIFICACAO_LIMITS.subject.min, NOTIFICACAO_LIMITS.subject.max, true),
    body: templateText(NOTIFICACAO_LIMITS.body.min, NOTIFICACAO_LIMITS.body.max, false),
  })
  .strict()
  .refine((v) => v.delayMaxMs >= v.delayMinMs, { path: ["delayMaxMs"], message: "Deve ser maior ou igual ao mínimo" })
  .refine((v) => v.windowStart !== v.windowEnd, { path: ["windowEnd"], message: "Início e fim não podem ser iguais" });

/** `Required` porque o tsconfig (strict: false) faz o zod inferir tudo como opcional. */
export type NotificacaoConfigInput = Required<z.infer<typeof NotificacaoConfigInputSchema>>;
export type NotificacaoConfig = NotificacaoConfigInput & { updatedAt: string | null };

/** Padrões (espelham os DEFAULTs da migration): desabilitado, 08h-20h em Maceió. */
export const NOTIFICACAO_CONFIG_DEFAULTS: NotificacaoConfigInput = {
  enabled: false,
  delayMinMs: 2000,
  delayMaxMs: 8000,
  batchSize: 20,
  maxPerHour: 100,
  windowStart: "08:00",
  windowEnd: "20:00",
  timezone: "America/Maceio",
  subject: "Alerta: estoque de sangue {{tipoSanguineo}} em nível {{situacao}}",
  body: "O estoque do tipo {{tipoSanguineo}} está em nível {{situacao}}.\n\nQuantidade atual: {{quantidade}}\nMínimo: {{minimo}}\nIdeal: {{ideal}}\nDetectado em: {{detectadoEm}}",
};

/** Nomes dos campos que mudaram (auditoria: nunca os valores). */
export function changedConfigFields(current: NotificacaoConfigInput, next: NotificacaoConfigInput): string[] {
  return (Object.keys(NOTIFICACAO_CONFIG_DEFAULTS) as Array<keyof NotificacaoConfigInput>).filter((k) => current[k] !== next[k]);
}

// ─── Destinatários ──────────────────────────────────────────────────────────

export const RECIPIENT_SOURCES = ["USER", "MANUAL", "CSV"] as const;
export type RecipientSource = (typeof RECIPIENT_SOURCES)[number];

export const NotificacaoEmailSchema = EmailSchema;

/** Tamanho máximo do nome do destinatário (depois de normalizado). */
export const NOME_MAX = 120;

/** Nome para o "Olá, <nome>!": sem caracteres de controle/quebras de linha, espaços colapsados, no máximo NOME_MAX; vazio => null. */
export function normalizeNome(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, NOME_MAX).trim();
  return s === "" ? null : s;
}

/** Destinatário já normalizado (e-mail válido em minúsculas; nome opcional). */
export type RecipientInput = { email: string; nome: string | null };

const RecipientEntrySchema = z.union([
  z.string().max(320),
  z.object({ email: z.string().max(320), nome: z.string().max(500).nullish() }).strict(),
]);
/** `emails`: texto simples (compatível) ou `{ email, nome? }`. */
export const AddRecipientsSchema = z.object({ emails: z.array(RecipientEntrySchema).min(1).max(200) }).strict();
/** PATCH de um destinatário: opt-out e/ou nome (null/vazio limpa o nome). */
export const UpdateRecipientSchema = z
  .object({ optOut: z.boolean().optional(), nome: z.string().max(500).nullable().optional() })
  .strict()
  .refine((v) => v.optOut !== undefined || v.nome !== undefined, { message: "Informe optOut e/ou nome" });
export const ImportUsersSchema = z.object({ somenteAdmins: z.boolean().default(false) }).strict();
export const SendTestSchema = z.object({ email: z.string().max(320) }).strict();

/** Máximo de linhas do CSV (e de bytes, no controller) numa importação. */
export const CSV_MAX_ROWS = 2000;
export const CSV_MAX_BYTES = 200 * 1024;

export const ImportCsvSchema = z
  .object({ csv: z.string().max(CSV_MAX_BYTES), modo: z.enum(["previa", "confirmar"]) })
  .strict();

/** E-mail normalizado (minúsculas, sem espaços) ou null se inválido. */
export function normalizeEmail(raw: string): string | null {
  const parsed = EmailSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** "joao.silva@dominio.com" => "j***@dominio.com" (histórico e logs nunca mostram o endereço inteiro). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

export type CsvRejected = { line: number; reason: "INVALID_EMAIL" | "TOO_MANY_ROWS" };
export type CsvParseResult = {
  /** E-mails válidos, únicos (sem diferenciar maiúsculas), na ordem do arquivo. */
  accepted: string[];
  /** Nome informado na linha do e-mail aceito (e-mail -> nome); só tem entrada quando a linha trouxe um nome. */
  nomes: Map<string, string>;
  /** Linhas cujo e-mail já apareceu antes no arquivo. */
  duplicates: number[];
  rejected: CsvRejected[];
  totalLines: number;
};

const HEADER_NAMES = new Set(["email", "e-mail", "emails", "e-mails", "mail", "correio"]);
const NAME_HEADER_NAMES = new Set(["nome", "name", "nome completo", "contato"]);

/** Separador: o que mais aparece na 1ª linha não vazia entre `;` `,` e tab (padrão `,`). */
export function detectSeparator(line: string): string {
  const counts = [";", ",", "\t"].map((s) => [s, line.split(s).length - 1] as const);
  const best = counts.reduce((a, b) => (b[1] > a[1] ? b : a));
  return best[1] > 0 ? best[0] : ",";
}

/** Divide uma linha respeitando aspas duplas (`"a,b"` e `""` escapado). */
export function splitCsvLine(line: string, sep: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { cells.push(cur); cur = ""; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

/**
 * Lê um CSV de e-mails: BOM ignorado, separador `,` `;` ou tab, cabeçalho opcional (coluna "email" e, se houver, "nome"; sem cabeçalho
 * usa a 1ª coluna como e-mail e a 2ª, se existir, como nome),
 * linhas vazias ignoradas. Duplicados (case-insensitive) e inválidos NÃO entram em `accepted`; o número da linha é o do arquivo (1-based).
 */
export function parseRecipientsCsv(content: string, maxRows = CSV_MAX_ROWS): CsvParseResult {
  const lines = (content.charCodeAt(0) === 0xfeff ? content.slice(1) : content).split(/\r\n|\r|\n/);
  const result: CsvParseResult = { accepted: [], nomes: new Map(), duplicates: [], rejected: [], totalLines: 0 };
  const first = lines.find((l) => l.trim() !== "");
  if (first === undefined) return result;
  const sep = detectSeparator(first);
  const headerCells = splitCsvLine(first, sep).map((c) => c.trim().toLowerCase());
  const headerIdx = headerCells.findIndex((c) => HEADER_NAMES.has(c));
  const hasHeader = headerIdx >= 0;
  const column = hasHeader ? headerIdx : 0;
  const nameIdx = hasHeader ? headerCells.findIndex((c) => NAME_HEADER_NAMES.has(c)) : 1;
  const headerLine = hasHeader ? lines.indexOf(first) : -1;
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    if (i === headerLine || lines[i].trim() === "") continue;
    result.totalLines++;
    const line = i + 1;
    if (result.totalLines > maxRows) {
      result.rejected.push({ line, reason: "TOO_MANY_ROWS" });
      continue;
    }
    const cells = splitCsvLine(lines[i], sep);
    const email = normalizeEmail(cells[column] ?? "");
    if (!email) result.rejected.push({ line, reason: "INVALID_EMAIL" });
    else if (seen.has(email)) result.duplicates.push(line);
    else {
      seen.add(email);
      result.accepted.push(email);
      const nome = nameIdx >= 0 ? normalizeNome(cells[nameIdx]) : null;
      if (nome && !nome.includes("@")) result.nomes.set(email, nome); // 2ª coluna com outro e-mail não é nome
    }
  }
  return result;
}

// ─── Decisões do worker ─────────────────────────────────────────────────────

/** Minutos desde 00:00 no fuso `timeZone`. */
export function minutesOfDay(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  return get("hour") * 60 + get("minute");
}

const toMinutes = (hhmmValue: string) => Number(hhmmValue.slice(0, 2)) * 60 + Number(hhmmValue.slice(3, 5));

/** `now` está dentro da janela [início, fim) no fuso? Início > fim atravessa a meia-noite. */
export function isWithinWindow(now: Date, w: { windowStart: string; windowEnd: string; timezone: string }): boolean {
  const cur = minutesOfDay(now, w.timezone);
  const start = toMinutes(w.windowStart);
  const end = toMinutes(w.windowEnd);
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** Quantos e-mails ainda podem sair nesta rodada: o menor entre o lote e o que sobra do teto/hora (nunca negativo). */
export function sendBudget(cfg: { batchSize: number; maxPerHour: number }, usedLastHour: number): number {
  return Math.max(0, Math.min(cfg.batchSize, cfg.maxPerHour - usedLastHour));
}

/** Espera aleatória (ms) em [min, max]; `random` injetável (0 <= r < 1). */
export function randomDelayMs(cfg: { delayMinMs: number; delayMaxMs: number }, random: () => number = Math.random): number {
  const span = Math.max(0, cfg.delayMaxMs - cfg.delayMinMs);
  return cfg.delayMinMs + Math.floor(random() * (span + 1));
}
