// Contrato (zod) e regras puras da Página de agendamento (sem I/O). Fonte única para o back; o front espelha em shared/captacaoPagina.ts.
import { z } from "zod";

export const PAGE_LIMITS = { title: { min: 3, max: 120 }, subtitle: 240, headerName: 80, message: 200, logoMax: 200_000, services: 100, domains: 20 } as const;

const DOMAIN_RE = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Logo: vazia, http(s) ou imagem embutida PNG/JPEG (nunca SVG nem `javascript:`). */
export function logoUrlError(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(value)) return value.length <= PAGE_LIMITS.logoMax ? null : "A imagem da logo é grande demais";
  if (value.length > 2048) return "Endereço da logo muito longo";
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? null : "O endereço da logo deve começar com https://";
  } catch {
    return "Endereço da logo inválido";
  }
}

/** Domínio permitido: sem esquema nem caminho, minúsculo; `*.` inclui subdomínios. */
export function normalizeDomain(raw: string): string | null {
  const d = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return DOMAIN_RE.test(d) && d.length <= 100 ? d : null;
}

const text = (max: number) => z.string().trim().max(max, `No máximo ${max} caracteres`);

export const BookingPageInputSchema = z
  .object({
    published: z.boolean(),
    title: z.string().trim().min(PAGE_LIMITS.title.min, "Informe o título da página").max(PAGE_LIMITS.title.max, `No máximo ${PAGE_LIMITS.title.max} caracteres`),
    subtitle: text(PAGE_LIMITS.subtitle),
    headerName: text(PAGE_LIMITS.headerName),
    logoUrl: z.string().max(PAGE_LIMITS.logoMax).nullable().refine((v) => logoUrlError(v) === null, { message: "Logo inválida" }),
    servicesMode: z.enum(["all", "selected"]),
    serviceIds: z.array(z.number().int().positive()).max(PAGE_LIMITS.services),
    allowSaveData: z.boolean(),
    allowRecover: z.boolean(),
    allowCancel: z.boolean(),
    emptyMessage: text(PAGE_LIMITS.message),
    receiptMessage: text(PAGE_LIMITS.message),
    embedDomains: z.array(z.string()).max(PAGE_LIMITS.domains),
    embedEvents: z.boolean(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.servicesMode === "selected" && v.serviceIds.length === 0) ctx.addIssue({ code: "custom", path: ["serviceIds"], message: "Marque pelo menos um serviço" });
    v.embedDomains.forEach((d, i) => { if (normalizeDomain(d) === null) ctx.addIssue({ code: "custom", path: ["embedDomains", i], message: `Domínio inválido: ${d}` }); });
  })
  .transform((v) => ({
    ...v,
    logoUrl: v.logoUrl || null,
    serviceIds: [...new Set(v.serviceIds)],
    embedDomains: [...new Set(v.embedDomains.map((d) => normalizeDomain(d) as string))],
  }));

export type BookingPageInput = z.infer<typeof BookingPageInputSchema>;

export interface BookingPageDto extends BookingPageInput {
  updatedAt: string | null;
  /** Prazo para confirmar pelo e-mail: definido pelo servidor (somente leitura). */
  confirmTtlMinutes: number;
}

/** O que a página pública precisa (sem metadados de gestão). `serviceIds` null = todos com agenda aberta. */
export interface PublicBookingPageDto {
  published: boolean;
  title: string;
  subtitle: string;
  headerName: string;
  logoUrl: string | null;
  serviceIds: number[] | null;
  emptyMessage: string;
  receiptMessage: string;
  rules: { saveData: boolean; recover: boolean; cancel: boolean };
  embed: { domains: string[]; events: boolean };
}

export const toPublicBookingPage = (p: BookingPageInput): PublicBookingPageDto => ({
  published: p.published,
  title: p.title,
  subtitle: p.subtitle,
  headerName: p.headerName,
  logoUrl: p.logoUrl,
  serviceIds: p.servicesMode === "selected" ? p.serviceIds : null,
  emptyMessage: p.emptyMessage,
  receiptMessage: p.receiptMessage,
  rules: { saveData: p.allowSaveData, recover: p.allowRecover, cancel: p.allowCancel },
  embed: { domains: p.embedDomains, events: p.embedEvents },
});

/** Nomes dos campos que mudaram (auditoria: nunca os valores). */
export function changedFields(before: BookingPageInput, after: BookingPageInput): string[] {
  return (Object.keys(after) as (keyof BookingPageInput)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort();
}
