-- Hemovida: trilha da correção manual do telefone do doador (PUT/DELETE /api/admin/captacao/hemovida/doadores/:id/telefone).
--  * 2 ações de auditoria novas no lookup captacao_audit_actions (UPDATE_DONOR_PHONE, REMOVE_DONOR_PHONE).
--  * O registro de auditoria guarda só o registro do doador; nunca o número.
-- Aditiva, idempotente, transacional (sem DDL de tabela/coluna).
-- Rollback: nenhum necessário (lookup sem efeito colateral); se preciso, DELETE das 2 linhas só depois de reverter o código
-- e de não haver captacao_audit_log com essas ações (FK).

BEGIN;
SET LOCAL lock_timeout = '15s';

INSERT INTO "captacao_audit_actions" ("code") VALUES
    ('UPDATE_DONOR_PHONE'),
    ('REMOVE_DONOR_PHONE')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
