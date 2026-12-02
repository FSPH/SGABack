-- Vincular/desvincular agenda comum a uma campanha (so gestao). Sem mudanca de tabela/coluna: apenas as duas novas acoes
-- na CHECK da auditoria (mesmo conjunto de services/captacaoAudit.ts, AUDIT_ACTIONS). Idempotente (DROP IF EXISTS).
-- Rollback: so recolocando a CHECK antiga APOS apagar as linhas LINK/UNLINK (apaga trilha de auditoria: prefira nao reverter).
-- O ADD CONSTRAINT varre a tabela de auditoria sob lock exclusivo (aceitavel no volume esperado).
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE',
                        'UPDATE_GLOBAL_CONSENT', 'UPDATE_DELIVERY_POLICY',
                        'DONOR_PROFILE_SAVE', 'DONOR_PROFILE_PREFILL', 'DONOR_PROFILE_ERASE',
                        'CREATE_CAMPAIGN', 'UPDATE_CAMPAIGN', 'DELETE_CAMPAIGN', 'SET_CAMPAIGN_STATUS',
                        'GENERATE_CAMPAIGN_AGENDA',
                        'CREATE_PARTNER', 'UPDATE_PARTNER', 'SET_PARTNER_ACTIVE', 'DELETE_PARTNER',
                        'LINK_CAMPAIGN_AGENDA', 'UNLINK_CAMPAIGN_AGENDA'));
