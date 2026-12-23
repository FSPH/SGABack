/**
 * Auditoria persistente (LGPD: registro das operações de tratamento) do acesso e das ações sobre
 * agendamentos. Só ids e ação: o registro nunca contém nome, e-mail, CPF ou resposta.
 * Falha ao gravar a auditoria propaga (fail-closed: sem trilha, sem acesso ao dado).
 */
import type { Client } from "../infra/CaptacaoAgenda.ts";
import { CaptacaoAuditLogModel } from "../infra/CaptacaoAuditLog.ts";

/** Tipos de ação das campanhas (migration 20261206000001_captacao_tipos_acao). */
export const ACTION_TYPE_AUDIT_ACTIONS = ["CREATE_ACTION_TYPE", "UPDATE_ACTION_TYPE", "SET_ACTION_TYPE_ACTIVE", "DELETE_ACTION_TYPE"] as const;

/** Metas personalizadas da campanha (migration 20261207000001_captacao_metas_personalizadas + 20261208000001_captacao_convite_campanha). */
export const CUSTOM_GOALS_AUDIT_ACTIONS = ["UPDATE_CAMPAIGN_GOALS"] as const;

/** Convite da campanha fechada (migration 20261208000001_captacao_convite_campanha): só ids, nunca token, hash nem e-mail. */
export const CAMPAIGN_INVITE_AUDIT_ACTIONS = ["ROTATE_CAMPAIGN_INVITE", "SEND_CAMPAIGN_INVITE"] as const;

/** Convite criado no primeiro acesso do gestor (migration 20261209000001_captacao_lgpd_agregados): só ids. */
export const CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS = ["CREATE_CAMPAIGN_INVITE"] as const;

/** Página de agendamento (migration 20261213000001_captacao_pagina_agendamento): só os NOMES dos campos alterados. */
export const BOOKING_PAGE_AUDIT_ACTIONS = ["UPDATE_BOOKING_PAGE"] as const;

/** Notificações internas por e-mail (migration 20261221000001_captacao_notificacoes_internas): só NOMES de campos e contagens, nunca e-mails. */
export const NOTIFICACAO_AUDIT_ACTIONS = ["UPDATE_NOTIFICATION_CONFIG", "ADD_NOTIFICATION_RECIPIENTS", "REMOVE_NOTIFICATION_RECIPIENT", "RESEND_NOTIFICATION"] as const;

/** Notificações internas por WhatsApp (migration 20261223000001_captacao_notificacao_whatsapp): só NOMES de campos e contagens, nunca telefones nem nomes. */
export const WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS = ["UPDATE_WHATSAPP_NOTIFICATION_CONFIG", "ADD_WHATSAPP_NOTIFICATION_RECIPIENTS", "REMOVE_WHATSAPP_NOTIFICATION_RECIPIENT", "RESEND_WHATSAPP_NOTIFICATION"] as const;

/** Convocação automática de doadores (migration 20261224000001_captacao_convocacao_automatica): só NOMES dos campos alterados. */
export const CONVOCACAO_AUTO_AUDIT_ACTIONS = ["UPDATE_CONVOCACAO_AUTOMATICA"] as const;

/** Parâmetros das faixas de estoque (migration 20261222000001_hemovida_estoque_param): só id, tipo e NOMES dos campos alterados. */
export const STOCK_PARAMS_AUDIT_ACTIONS = ["UPDATE_STOCK_PARAMS"] as const;

export const MENSAGEM_TEMPLATE_AUDIT_ACTIONS = ["UPDATE_MENSAGEM_TEMPLATE"] as const;

/** Telefone corrigido do doador do Hemovida (migration 20261231000001_captacao_audit_telefone_doador): só o registro, nunca o número. */
export const DONOR_PHONE_AUDIT_ACTIONS = ["UPDATE_DONOR_PHONE", "REMOVE_DONOR_PHONE"] as const;

/** Mesmo conjunto do lookup captacao_audit_actions (prisma/migrations: 20261205000001_normalizacao_dominios + 20261206000001_captacao_tipos_acao + 20261207000001_captacao_metas_personalizadas + 20261208000001_captacao_convite_campanha + 20261209000001_captacao_lgpd_agregados). */
export const AUDIT_ACTIONS = [
  "LIST_APPOINTMENTS",
  "VIEW_APPOINTMENT",
  "CANCEL_APPOINTMENT",
  "BULK_CANCEL_BY_IP",
  "SET_ATTENDANCE",
  "RESEND_EMAIL",
  "ANONYMIZE_APPOINTMENT",
  "PERSON_SEARCH",
  "SELF_ERASE",
  "UPDATE_GLOBAL_CONSENT",
  "UPDATE_DELIVERY_POLICY",
  "DONOR_PROFILE_SAVE",
  "DONOR_PROFILE_PREFILL",
  "DONOR_PROFILE_ERASE",
  "CREATE_CAMPAIGN",
  "UPDATE_CAMPAIGN",
  "DELETE_CAMPAIGN",
  "SET_CAMPAIGN_STATUS",
  "GENERATE_CAMPAIGN_AGENDA",
  "CREATE_PARTNER",
  "UPDATE_PARTNER",
  "SET_PARTNER_ACTIVE",
  "DELETE_PARTNER",
  "LINK_CAMPAIGN_AGENDA",
  "UNLINK_CAMPAIGN_AGENDA",
  ...ACTION_TYPE_AUDIT_ACTIONS,
  ...CUSTOM_GOALS_AUDIT_ACTIONS,
  ...CAMPAIGN_INVITE_AUDIT_ACTIONS,
  ...CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS,
  ...BOOKING_PAGE_AUDIT_ACTIONS,
  ...NOTIFICACAO_AUDIT_ACTIONS,
  ...WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS,
  ...STOCK_PARAMS_AUDIT_ACTIONS,
  ...CONVOCACAO_AUTO_AUDIT_ACTIONS,
  ...MENSAGEM_TEMPLATE_AUDIT_ACTIONS,
  ...DONOR_PHONE_AUDIT_ACTIONS,
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** `details`: metadados NÃO pessoais da ação (ex.: versões e sha256 do consentimento global; nunca o texto). */
export type AuditTarget = { agendaId?: number | null; agendamentoId?: number | null; details?: Record<string, unknown> };

export async function audit(action: AuditAction, userId: number | null, now: Date, targets: AuditTarget[] = [{}], client?: Client) {
  const list = targets.length ? targets : [{}];
  await CaptacaoAuditLogModel.record(
    list.map((t) => ({ userId, action, agendaId: t.agendaId ?? null, agendamentoId: t.agendamentoId ?? null, details: t.details, at: now })),
    client,
  );
}
