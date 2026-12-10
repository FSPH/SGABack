import { z } from "zod";

const motivo = z.string().trim().max(300);
const chaves = z.array(z.string().trim().min(3).max(80)).max(200);

export const moduloCreateBody = z.object({
  code: z.string().trim().max(40),
  nome: z.string().trim().max(80),
  descricao: z.string().trim().max(500).nullish(),
  permissionModules: chaves.optional(),
  ativo: z.boolean().optional(),
  ordem: z.number().int().optional(),
  motivo: motivo.nullish(),
});

/** `code` é imutável: chave desconhecida (inclusive `code`) é rejeitada (strict). */
export const moduloUpdateBody = z.object({
  nome: z.string().trim().max(80).optional(),
  descricao: z.string().trim().max(500).nullish(),
  permissionModules: chaves.optional(),
  ativo: z.boolean().optional(),
  ordem: z.number().int().optional(),
  motivo: motivo.nullish(),
}).strict();

export const precoCreateBody = z.object({ amountCents: z.number().int(), motivo: motivo.nullish() });

const dias = z.number().int();
export const reguaBody = z.object({
  trialDays: dias, diasAviso: dias, diasRestrita: dias, diasSuspensa: dias, diasCortada: dias, staleHours: dias,
  motivo: motivo.nullish(),
});

export const isencaoBody = z.object({ exempt: z.boolean(), motivo: motivo.nullish() }).strict();

export const trialBody = z.object({ trialEndsAt: z.string().datetime({ offset: true }), motivo: motivo.nullish() }).strict();

const diasOpt = z.number().int().nullish();
/** Override: qualquer subconjunto dos 6 campos (null/ausente herda do global). */
export const reguaOverrideBody = z.object({
  trialDays: diasOpt, diasAviso: diasOpt, diasRestrita: diasOpt, diasSuspensa: diasOpt, diasCortada: diasOpt, staleHours: diasOpt,
  motivo: motivo.nullish(),
}).strict();

export const motivoBody = z.object({ motivo: motivo.nullish() }).strict();

export const contasQuery = z.object({
  estado: z.enum(["ISENTA", "TRIAL", "ATIVA", "AVISO", "RESTRITA", "SUSPENSA", "CORTADA"]).optional(),
  isenta: z.enum(["true", "false"]).optional(),
  busca: z.string().trim().max(80).optional(),
}).strict();

// ── empresa: /api/admin/assinatura (o empresaId NUNCA vem do corpo) ──
const codigosDeModulo = z.array(z.string().trim().min(2).max(40)).min(1).max(20);

export const checkoutBody = z.object({
  modulos: codigosDeModulo,
  metodo: z.enum(["cartao", "boleto_pix"]),
  /** Só boleto/Pix: o Stripe envia a fatura mensal por e-mail. */
  email: z.string().trim().email().max(254).optional(),
}).strict();

export const alterarModulosBody = z.object({ modulos: codigosDeModulo }).strict();

export const alterarModulosQuery = z.object({ preview: z.enum(["true", "false"]).optional() }).strict();
