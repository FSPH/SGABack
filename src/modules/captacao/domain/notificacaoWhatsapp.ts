/**
 * Notificações internas por WhatsApp (aviso de estoque sanguíneo crítico para os funcionários): regras PURAS (sem I/O).
 * Espelha domain/notificacaoInterna.ts (e reaproveita janela de horário, espera aleatória, teto/hora e variáveis do template),
 * trocando e-mail por telefone celular brasileiro e removendo o assunto. Quem grava e envia fica em infra/ e application/.
 */
import { z } from "zod";
import { TimeZoneSchema } from "./captacao.ts";
import { normalizarUm, soDigitos } from "./telefone.ts";
import {
  CSV_MAX_BYTES, CSV_MAX_ROWS, detectSeparator, hhmm, normalizeNome, splitCsvLine, templateText,
} from "./notificacaoInterna.ts";

export const WHATSAPP_LIMITS = {
  delayMaxMs: 600_000,
  batchSize: { min: 1, max: 100 },
  maxPerHour: { min: 1, max: 2000 },
  body: { min: 3, max: 1000 },
} as const;

export const WhatsappConfigInputSchema = z
  .object({
    enabled: z.boolean(),
    delayMinMs: z.number().int().min(0).max(WHATSAPP_LIMITS.delayMaxMs),
    delayMaxMs: z.number().int().min(0).max(WHATSAPP_LIMITS.delayMaxMs),
    batchSize: z.number().int().min(WHATSAPP_LIMITS.batchSize.min).max(WHATSAPP_LIMITS.batchSize.max),
    maxPerHour: z.number().int().min(WHATSAPP_LIMITS.maxPerHour.min).max(WHATSAPP_LIMITS.maxPerHour.max),
    windowStart: hhmm,
    windowEnd: hhmm,
    timezone: TimeZoneSchema,
    body: templateText(WHATSAPP_LIMITS.body.min, WHATSAPP_LIMITS.body.max, false),
  })
  .strict()
  .refine((v) => v.delayMaxMs >= v.delayMinMs, { path: ["delayMaxMs"], message: "Deve ser maior ou igual ao mínimo" })
  .refine((v) => v.windowStart !== v.windowEnd, { path: ["windowEnd"], message: "Início e fim não podem ser iguais" });

/** `Required` porque o tsconfig (strict: false) faz o zod inferir tudo como opcional. */
export type WhatsappConfigInput = Required<z.infer<typeof WhatsappConfigInputSchema>>;
export type WhatsappConfig = WhatsappConfigInput & { updatedAt: string | null };

/** Padrões (espelham os DEFAULTs da migration): desabilitado, conservador (risco de bloqueio do número), 08h-20h em Maceió. */
export const WHATSAPP_CONFIG_DEFAULTS: WhatsappConfigInput = {
  enabled: false,
  delayMinMs: 8000,
  delayMaxMs: 20000,
  batchSize: 10,
  maxPerHour: 30,
  windowStart: "08:00",
  windowEnd: "20:00",
  timezone: "America/Maceio",
  body: "Alerta: o estoque do tipo {{tipoSanguineo}} está em nível {{situacao}}.\n\nQuantidade atual: {{quantidade}}\nMínimo: {{minimo}}\nIdeal: {{ideal}}\nDetectado em: {{detectadoEm}}",
};

/** Nomes dos campos que mudaram (auditoria: nunca os valores). */
export function changedWhatsappFields(current: WhatsappConfigInput, next: WhatsappConfigInput): string[] {
  return (Object.keys(WHATSAPP_CONFIG_DEFAULTS) as Array<keyof WhatsappConfigInput>).filter((k) => current[k] !== next[k]);
}

// ─── Destinatários ──────────────────────────────────────────────────────────

export const WHATSAPP_SOURCES = ["MANUAL", "CSV"] as const;
export type WhatsappSource = (typeof WHATSAPP_SOURCES)[number];

/**
 * Celular BR no formato final do envio ("55" + DDD + 9 dígitos), ou null. Aceita máscara/aspas/DDI. Exige DDD no texto
 * (senão o normalizador chutaria um DDD padrão) e só celular (status ok/corrigido; fixo e inválido são recusados).
 */
export function normalizeWhatsappPhone(raw: unknown): string | null {
  const digits = soDigitos(raw);
  if (digits.length < 10) return null;
  const r = normalizarUm(digits);
  return (r.status === "ok" || r.status === "corrigido") && /^55\d{11}$/.test(r.whatsapp) ? r.whatsapp : null;
}

/** "5582999998888" => "5582*****8888" (DDI+DDD, asteriscos, últimos 4): histórico e logs nunca mostram o número inteiro. */
export function maskPhone(telefone: string): string {
  if (telefone.length < 9) return "***";
  return `${telefone.slice(0, 4)}${"*".repeat(telefone.length - 8)}${telefone.slice(-4)}`;
}

/** Destinatário já normalizado (telefone 55+DDD+celular; nome opcional). */
export type WhatsappRecipientInput = { telefone: string; nome: string | null };

const RecipientEntrySchema = z.union([
  z.string().max(60),
  z.object({ telefone: z.string().max(60), nome: z.string().max(500).nullish() }).strict(),
]);
/** `telefones`: texto simples ou `{ telefone, nome? }`. */
export const AddWhatsappRecipientsSchema = z.object({ telefones: z.array(RecipientEntrySchema).min(1).max(200) }).strict();
export const SendWhatsappTestSchema = z.object({ telefone: z.string().max(60) }).strict();
export const ImportWhatsappCsvSchema = z
  .object({ csv: z.string().max(CSV_MAX_BYTES), modo: z.enum(["previa", "confirmar"]) })
  .strict();

export type WhatsappCsvRejected = { line: number; reason: "INVALID_PHONE" | "TOO_MANY_ROWS" };
export type WhatsappCsvParseResult = {
  /** Telefones válidos e únicos, na ordem do arquivo. */
  accepted: string[];
  /** Nome informado na linha do telefone aceito (telefone -> nome). */
  nomes: Map<string, string>;
  /** Linhas cujo telefone já apareceu antes no arquivo. */
  duplicates: number[];
  rejected: WhatsappCsvRejected[];
  totalLines: number;
};

const PHONE_HEADERS = new Set(["telefone", "celular", "whatsapp", "fone", "numero", "número"]);
const NAME_HEADERS = new Set(["nome", "name", "nome completo", "contato"]);

/** Nome só é aceito se não parecer um segundo telefone (2ª coluna sem cabeçalho). */
const nomeValido = (nome: string | null): nome is string => nome !== null && soDigitos(nome).length < 8;

/**
 * Lê um CSV de telefones: BOM ignorado, separador `,` `;` ou tab, cabeçalho opcional (telefone/celular/whatsapp/fone/numero e,
 * se houver, nome/name/nome completo/contato, em qualquer ordem; sem cabeçalho: 1ª coluna telefone, 2ª nome), linhas vazias
 * ignoradas. Duplicados e inválidos NÃO entram em `accepted`; o número da linha é o do arquivo (1-based).
 */
export function parseWhatsappCsv(content: string, maxRows = CSV_MAX_ROWS): WhatsappCsvParseResult {
  const lines = (content.charCodeAt(0) === 0xfeff ? content.slice(1) : content).split(/\r\n|\r|\n/);
  const result: WhatsappCsvParseResult = { accepted: [], nomes: new Map(), duplicates: [], rejected: [], totalLines: 0 };
  const first = lines.find((l) => l.trim() !== "");
  if (first === undefined) return result;
  const sep = detectSeparator(first);
  const headerCells = splitCsvLine(first, sep).map((c) => c.trim().toLowerCase());
  const headerIdx = headerCells.findIndex((c) => PHONE_HEADERS.has(c));
  const hasHeader = headerIdx >= 0;
  const column = hasHeader ? headerIdx : 0;
  const nameIdx = hasHeader ? headerCells.findIndex((c) => NAME_HEADERS.has(c)) : 1;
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
    const telefone = normalizeWhatsappPhone(cells[column] ?? "");
    if (!telefone) result.rejected.push({ line, reason: "INVALID_PHONE" });
    else if (seen.has(telefone)) result.duplicates.push(line);
    else {
      seen.add(telefone);
      result.accepted.push(telefone);
      const nome = nameIdx >= 0 ? normalizeNome(cells[nameIdx]) : null;
      if (nomeValido(nome)) result.nomes.set(telefone, nome);
    }
  }
  return result;
}
