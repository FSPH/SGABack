// Contrato (zod) e domínio puro dos Tipos de Ação da Captação (sem I/O, sem framework). Fonte única para o back e o front.
// O tipo é um cadastro INTERNO e editável pela gestão; a campanha aponta para ele por `actionTypeId` (FK RESTRICT). Os limites
// espelham o CHECK da migration 20261206000001_captacao_tipos_acao (LIMITS.actionType em captacao.ts). Nunca aparece na rota pública.
import { z } from "zod";
import { LIMITS, normalizeNameKey } from "./captacao.ts";
import type { CampaignActionType } from "./captacaoCampanha.ts";

const L = LIMITS.actionType;

/** Chave de unicidade do nome do tipo (captacao_tipos_acao.nome_key): mesma normalização dos parceiros. */
export const normalizeActionTypeName = normalizeNameKey;

/**
 * Código LEGADO (captacao_campanhas.action_type, mantida por compat) dos 7 tipos semeados, pela chave do nome. Qualquer outro
 * tipo (criado pela gestão) grava 'OUTRO'.
 */
const LEGACY_CODE_BY_KEY: Readonly<Record<string, CampaignActionType>> = {
  "acao externa / movel": "COLETA_EXTERNA_MOVEL",
  mutirao: "MUTIRAO",
  "campanha online": "CAMPANHA_ONLINE",
  "fixa na unidade": "FIXA_NO_HEMOCENTRO",
  "estoque critico": "ESTOQUE_CRITICO",
  "data comemorativa": "DATA_COMEMORATIVA",
  outro: "OUTRO",
};

/** Chave do nome do tipo semeado que corresponde a um código legado (usado pelo seed de desenvolvimento). */
export const actionTypeKeyForLegacyCode = (code: CampaignActionType): string =>
  Object.entries(LEGACY_CODE_BY_KEY).find(([, c]) => c === code)?.[0] ?? "outro";

export const legacyActionTypeCode = (nomeKey: string): CampaignActionType => LEGACY_CODE_BY_KEY[nomeKey] ?? "OUTRO";

// ─── Entrada ────────────────────────────────────────────────────────────────

const NomeSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/\s+/g, " "))
  .pipe(z.string().min(L.nome.min, `O nome deve ter ao menos ${L.nome.min} caracteres`).max(L.nome.max));

/** Opcional e anulável; texto em branco vira null. */
const DescricaoSchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.string().trim().max(L.descricao).nullable(),
);

/** POST /tipos-acao. `.strict()`: campo desconhecido (inclusive `id`, `nomeKey`) => 400. Só `nome` é obrigatório. */
export const ActionTypeInputSchema = z
  .object({ nome: NomeSchema, descricao: DescricaoSchema.optional(), ativo: z.boolean().default(true) })
  .strict();
export type ActionTypeInput = z.infer<typeof ActionTypeInputSchema>;

/** PATCH /tipos-acao/:id (parcial; campo ausente = não muda; descricao null/"" limpa). */
export const ActionTypeUpdateSchema = z.object({ nome: NomeSchema, descricao: DescricaoSchema, ativo: z.boolean() }).partial().strict();
export type ActionTypeUpdate = z.infer<typeof ActionTypeUpdateSchema>;

// ─── Saída (contrato para o front) ──────────────────────────────────────────

export type ActionTypeDto = {
  id: number;
  nome: string;
  descricao: string | null;
  ativo: boolean;
  /** Campanhas que usam o tipo (qualquer status). */
  campaignCount: number;
  createdAt: string;
  updatedAt: string;
};

/** GET /tipos-acao: todos (inclusive inativos), por nome. */
export type ActionTypeListResponse = { items: ActionTypeDto[]; total: number };

/** 409 ACTION_TYPE_CONFLICT: `fields.nome` + o tipo que já existe (o front o reutiliza). */
export type ActionTypeConflictBody = { error: string; code: "ACTION_TYPE_CONFLICT"; fields: { nome: string }; existing: ActionTypeDto };

/** 409 TYPE_IN_USE (DELETE de tipo com campanhas): o front sugere inativar. */
export type ActionTypeInUseBody = { error: string; code: "TYPE_IN_USE"; campaignCount: number };

export type ActionTypeDeleteResponse = { success: true };
