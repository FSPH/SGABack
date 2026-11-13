// Contrato (zod) e domínio puro dos Parceiros da Captação (sem I/O, sem framework). Fonte única para o back e o front.
// O parceiro (empresa/instituição que recebe ou apoia uma ação) concentra o logo, o CNPJ, o COORDENADOR e o endereço;
// a campanha só aponta para ele (captacao_campanhas.partner_id). Os limites espelham os CHECKs da migration
// 20261110000001_captacao_parceiros (LIMITS.partner em captacao.ts). O parceiro NUNCA aparece na rota pública.
import { z } from "zod";
import { EmailSchema, LIMITS, onlyDigits, queryInt } from "./captacao.ts";
import { HttpsUrlSchema, addressShape, opt } from "./captacaoCampanha.ts";

const P = LIMITS.partner;

// ─── Normalização do nome e CNPJ ────────────────────────────────────────────

/**
 * Chave de unicidade do nome (captacao_parceiros.name_key): sem acento, minúsculas, espaços colapsados e aparados.
 * "  Hospital  SÃO Lucas " e "hospital sao lucas" são o MESMO parceiro. Fonte única: o back grava e compara só por aqui.
 */
export function normalizePartnerName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const CNPJ_WEIGHTS_12 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS_13 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

const cnpjCheckDigit = (digits: string, weights: number[]): number => {
  const sum = weights.reduce((acc, w, i) => acc + w * Number(digits[i]), 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
};

/** CNPJ com 14 dígitos (só números), não repetido e com os dois dígitos verificadores corretos. */
export function isValidCnpj(value: string): boolean {
  const d = onlyDigits(value);
  if (d.length !== P.cnpjDigits || /^(\d)\1+$/.test(d)) return false;
  const first = cnpjCheckDigit(d, CNPJ_WEIGHTS_12);
  return first === Number(d[12]) && cnpjCheckDigit(d, CNPJ_WEIGHTS_13) === Number(d[13]);
}

// ─── Entrada ────────────────────────────────────────────────────────────────

const PartnerNameSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/\s+/g, " "))
  .pipe(z.string().min(P.name.min, `O nome deve ter ao menos ${P.name.min} caracteres`).max(P.name.max));

const partnerShape = {
  name: PartnerNameSchema,
  logoUrl: opt(HttpsUrlSchema),
  /** Gravado só com números; o formato com máscara é aceito na entrada. */
  cnpj: opt(
    z
      .string()
      .trim()
      .transform(onlyDigits)
      .refine(isValidCnpj, "CNPJ inválido"),
  ),
  coordinatorName: opt(z.string().trim().min(P.coordinatorName.min).max(P.coordinatorName.max)),
  coordinatorEmail: opt(EmailSchema),
  coordinatorPhone: opt(
    z
      .string()
      .trim()
      .max(P.phone)
      .regex(/^[0-9+()\-.\s]{8,30}$/, "Telefone inválido"),
  ),
  ...addressShape,
  active: z.boolean(),
};

/** POST /parceiros. `.strict()`: campo desconhecido (inclusive `id`, `nameKey`, `createdBy`) => 400. Só `name` é obrigatório. */
export const PartnerInputSchema = z
  .object({ ...partnerShape, active: partnerShape.active.default(true) })
  .strict();
export type PartnerInput = z.infer<typeof PartnerInputSchema>;

/** PUT /parceiros/:id (parcial; campo ausente = não muda; null limpa os opcionais; `active` reativa/inativa). */
export const PartnerUpdateSchema = z.object(partnerShape).partial().strict();
export type PartnerUpdate = z.infer<typeof PartnerUpdateSchema>;

/** GET /parceiros (query string; parâmetro desconhecido => 400). `active` ausente = todos. */
export const PartnerListQuerySchema = z
  .object({
    q: z.string().trim().min(2).max(100).optional(),
    active: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional(),
    page: queryInt(1, 100_000, 1),
    limit: queryInt(1, P.pageMax, 20),
  })
  .strict();
export type PartnerListQuery = z.infer<typeof PartnerListQuerySchema>;

// ─── Saída (contrato para o front) ──────────────────────────────────────────

export type PartnerDto = {
  id: number;
  name: string;
  logoUrl: string | null;
  /** 14 dígitos, sem máscara. */
  cnpj: string | null;
  coordinatorName: string | null;
  coordinatorEmail: string | null;
  coordinatorPhone: string | null;
  addressLine: string | null;
  addressNumber: string | null;
  addressComplement: string | null;
  district: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  active: boolean;
  /** Campanhas que apontam para o parceiro (qualquer status). */
  campaignCount: number;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
};

export type PartnerListResponse = { items: PartnerDto[]; total: number; page: number; limit: number };

/** 409 PARTNER_CONFLICT: `fields.name` e/ou `fields.cnpj` + o parceiro que já existe (o front o reutiliza). */
export type PartnerConflictBody = {
  error: string;
  code: "PARTNER_CONFLICT";
  fields: { name?: string; cnpj?: string };
  existing: PartnerDto;
};

/** DELETE /parceiros/:id: sem campanhas apaga de verdade; com campanhas só inativa (o vínculo das campanhas é preservado). */
export type PartnerDeleteResponse = { success: true; action: "DELETED" | "DEACTIVATED"; campaignCount: number };
