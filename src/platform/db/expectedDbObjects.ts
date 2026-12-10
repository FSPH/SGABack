/**
 * Objetos de banco que as migrations garantem e que o Prisma Client não usa diretamente (fonte única para o
 * diagnóstico, para a verificação de prontidão no boot e para o teste das migrations). `def` é a definição EXATA
 * que o Postgres devolve (pg_get_triggerdef / pg_indexes.indexdef): a prontidão compara por igualdade, então um
 * objeto homônimo adulterado (outra tabela, outros eventos, outra função, outro predicado, não-único) é acusado.
 * Criados por prisma/migrations/0_baseline (índices), 20261201000001_restaura_integridade e 20261204000001_limpeza_legado
 * (congelamento da prova legada; o trigger-ponte captacao_regras_fill_interval foi removido nela).
 */

export type ExpectedIndex = { name: string; def: string };
export type ExpectedTrigger = { name: string; table: string; def: string };

/** Índices parciais (declarados no schema.prisma com `where: raw(...)`). */
export const EXPECTED_PARTIAL_INDEX_DEFS: readonly ExpectedIndex[] = [
  {
    name: "captacao_agendamentos_person_day_active_key",
    def: "CREATE UNIQUE INDEX captacao_agendamentos_person_day_active_key ON public.captacao_agendamentos USING btree (agenda_id, person_key, slot_date) WHERE (status = ANY (ARRAY['AGENDADO'::text, 'PENDENTE_CONFIRMACAO'::text]))",
  },
  {
    name: "captacao_questionarios_one_draft_key",
    def: "CREATE UNIQUE INDEX captacao_questionarios_one_draft_key ON public.captacao_questionarios USING btree (agenda_id) WHERE (status = 'DRAFT'::text)",
  },
  {
    name: "captacao_questionarios_one_published_key",
    def: "CREATE UNIQUE INDEX captacao_questionarios_one_published_key ON public.captacao_questionarios USING btree (agenda_id) WHERE (status = 'PUBLISHED'::text)",
  },
  {
    name: "captacao_agendamentos_ticket_id_key",
    def: "CREATE UNIQUE INDEX captacao_agendamentos_ticket_id_key ON public.captacao_agendamentos USING btree (ticket_id) WHERE (ticket_id IS NOT NULL)",
  },
  {
    name: "captacao_agendamentos_retention_idx",
    def: "CREATE INDEX captacao_agendamentos_retention_idx ON public.captacao_agendamentos USING btree (slot_start) WHERE (anonymized_at IS NULL)",
  },
  {
    name: "captacao_agendamentos_pending_expiry_idx",
    def: "CREATE INDEX captacao_agendamentos_pending_expiry_idx ON public.captacao_agendamentos USING btree (confirm_expires_at) WHERE (status = 'PENDENTE_CONFIRMACAO'::text)",
  },
  {
    name: "captacao_email_outbox_sent_at_idx",
    def: "CREATE INDEX captacao_email_outbox_sent_at_idx ON public.captacao_email_outbox USING btree (sent_at) WHERE (status = 'SENT'::text)",
  },
  {
    name: "captacao_email_outbox_pending_created_at_idx",
    def: "CREATE INDEX captacao_email_outbox_pending_created_at_idx ON public.captacao_email_outbox USING btree (created_at) WHERE (status = 'PENDING'::text)",
  },
];

/** Triggers de imutabilidade/consistência (o schema.prisma não os expressa). */
export const EXPECTED_TRIGGER_DEFS: readonly ExpectedTrigger[] = [
  {
    name: "captacao_consent_versions_no_update",
    table: "captacao_consent_versions",
    def: "CREATE TRIGGER captacao_consent_versions_no_update BEFORE UPDATE ON public.captacao_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_consent_versions_immutable()",
  },
  {
    name: "captacao_consent_versions_no_delete",
    table: "captacao_consent_versions",
    def: "CREATE TRIGGER captacao_consent_versions_no_delete BEFORE DELETE ON public.captacao_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_consent_versions_immutable()",
  },
  {
    name: "captacao_consent_versions_no_truncate",
    table: "captacao_consent_versions",
    def: "CREATE TRIGGER captacao_consent_versions_no_truncate BEFORE TRUNCATE ON public.captacao_consent_versions FOR EACH STATEMENT EXECUTE FUNCTION captacao_consent_versions_immutable()",
  },
  {
    name: "captacao_global_consent_versions_immutable",
    table: "captacao_global_consent_versions",
    def: "CREATE TRIGGER captacao_global_consent_versions_immutable BEFORE DELETE OR UPDATE ON public.captacao_global_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_versions_immutable()",
  },
  {
    name: "captacao_global_consent_versions_no_truncate",
    table: "captacao_global_consent_versions",
    def: "CREATE TRIGGER captacao_global_consent_versions_no_truncate BEFORE TRUNCATE ON public.captacao_global_consent_versions FOR EACH STATEMENT EXECUTE FUNCTION captacao_global_consent_versions_no_truncate()",
  },
  {
    name: "captacao_global_consent_versions_check_insert",
    table: "captacao_global_consent_versions",
    def: "CREATE TRIGGER captacao_global_consent_versions_check_insert BEFORE INSERT ON public.captacao_global_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_versions_check_insert()",
  },
  {
    name: "captacao_global_consent_head_check_update",
    table: "captacao_global_consent_head",
    def: "CREATE TRIGGER captacao_global_consent_head_check_update BEFORE UPDATE ON public.captacao_global_consent_head FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_head_check_update()",
  },
  {
    name: "captacao_global_consent_head_no_delete",
    table: "captacao_global_consent_head",
    def: "CREATE TRIGGER captacao_global_consent_head_no_delete BEFORE DELETE ON public.captacao_global_consent_head FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_head_no_delete()",
  },
  {
    name: "captacao_global_consent_head_no_truncate",
    table: "captacao_global_consent_head",
    def: "CREATE TRIGGER captacao_global_consent_head_no_truncate BEFORE TRUNCATE ON public.captacao_global_consent_head FOR EACH STATEMENT EXECUTE FUNCTION captacao_global_consent_head_no_delete()",
  },
];

export const EXPECTED_PARTIAL_INDEXES = EXPECTED_PARTIAL_INDEX_DEFS.map((i) => i.name);
export const EXPECTED_TRIGGERS = EXPECTED_TRIGGER_DEFS.map((t) => t.name);

/**
 * Índices únicos parciais/de expressão da COBRANÇA (migrations 20261218000001 e 20261218000003): uma versão de preço corrente por módulo e uma
 * régua global. Só os NOMES (sem `def`): entram no diagnóstico operacional (db:diagnostico); a cobrança não tem verificação de prontidão no boot
 * (nada é bloqueado por ela na fatia 1) e não é comparada com o `indexdef` do Postgres.
 */
export const EXPECTED_COBRANCA_PARTIAL_INDEXES: readonly string[] = ["billing_module_prices_current_key", "billing_regua_global_key"];
