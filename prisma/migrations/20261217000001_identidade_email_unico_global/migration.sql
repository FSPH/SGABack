-- Identidade: e-mail GLOBALMENTE único (login unificado: a empresa é reconhecida pelo e-mail, o usuário não digita mais a empresa).
-- Antes: único por empresa (users_empresa_operadora_id_email_key) e, para super-admin, índice parcial. Agora: UNIQUE INDEX em lower(email)
-- para TODOS os usuários (empresas e super-admin). Os índices antigos ficam (redundantes, inofensivos; facilita o rollback).
-- Seguro para dados: NÃO apaga nem altera nenhuma linha. Se houver e-mails duplicados (case-insensitive) entre empresas, o bloco DO
-- ABORTA a migration (e a transação inteira) com mensagem clara; o operador resolve (renomeia/desativa/remove conscientemente) e reaplica.
-- A mensagem não lista e-mails (PII em log de deploy): use a consulta indicada para investigar.
-- Idempotente: IF NOT EXISTS (2ª execução = no-op). Transacional, com lock_timeout (CREATE INDEX toma lock de escrita em users; tabela pequena).
-- PRÉ-REQUISITO: o app novo (login por e-mail sem empresa) já trata EMAIL_IN_USE global; o app antigo continua funcionando (só passa a receber 409
-- ao repetir e-mail entre empresas).
-- Investigar duplicados antes de aplicar:
--   SELECT lower(email) AS email, count(*), array_agg(id ORDER BY id) AS user_ids, array_agg(empresa_operadora_id ORDER BY id) AS empresas
--     FROM users GROUP BY lower(email) HAVING count(*) > 1;
-- Rollback (manual): DROP INDEX IF EXISTS "users_email_lower_key";

BEGIN;
SET LOCAL lock_timeout = '15s';

DO $$
DECLARE
  duplicados INTEGER;
BEGIN
  SELECT count(*) INTO duplicados
    FROM (SELECT lower(email) FROM users GROUP BY lower(email) HAVING count(*) > 1) d;
  IF duplicados > 0 THEN
    RAISE EXCEPTION 'users: % e-mail(s) duplicado(s) (case-insensitive) entre usuarios/empresas impedem a unicidade global. Nada foi alterado. Resolva os duplicados (renomear/desativar) e reaplique. Consulta: SELECT lower(email), count(*), array_agg(id) FROM users GROUP BY lower(email) HAVING count(*) > 1;', duplicados
      USING ERRCODE = 'unique_violation';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "users_email_lower_key" ON "users" (lower("email"));

COMMIT;
