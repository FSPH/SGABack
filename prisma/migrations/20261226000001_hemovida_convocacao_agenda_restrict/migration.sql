-- Hemovida: agenda da convocação por WhatsApp (link de agendamento da resposta SIM) passa a ser obrigatória NO CÓDIGO e protegida no banco.
--  * hemovida_convocacao.agenda_id e captacao_convocacao_auto_config.agenda_id: a FK troca de SET NULL (20261225000001) para RESTRICT.
--    Convocação com agenda: excluir a agenda apagaria em silêncio o destino do link que já está no WhatsApp do doador (e o histórico
--    perderia a agenda); configuração automática com agenda: a exclusão desligaria a convocação sem ninguém ver. Com RESTRICT a exclusão
--    falha (P2003) e a aplicação responde 409 AGENDA_EM_CONVOCACAO (captacaoAgendaAdmin.deleteAgenda); a agenda pode ser INATIVADA.
--  * As colunas continuam NULLABLE: as convocações/configurações antigas ficam NULL. A obrigatoriedade é validada na aplicação
--    (convocar exige agendaId; a configuração ligada exige agenda). Sem CHECK (nem NOT VALID): um CHECK NOT VALID ainda valeria para
--    UPDATE de linha legada (ex.: trocar só o DDD de uma configuração antiga) e travaria dado antigo.
--  * ADD COLUMN IF NOT EXISTS por idempotência (as colunas já vêm da 20261225000001).
-- Nomes de constraint iguais aos do schema.prisma (hemovida_convocacao_agenda_id_fkey = padrão do Prisma; captacao_conv_auto_config_agenda_id_fkey = map:).
-- Transacional e idempotente (DROP CONSTRAINT IF EXISTS + ADD). Nenhum dado é alterado.
-- Rollback (manual, só depois de reverter o código): recriar as duas FKs com ON DELETE SET NULL (como em 20261225000001).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "hemovida_convocacao" ADD COLUMN IF NOT EXISTS "agenda_id" INTEGER;
ALTER TABLE "hemovida_convocacao" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_agenda_id_fkey";
ALTER TABLE "hemovida_convocacao" ADD CONSTRAINT "hemovida_convocacao_agenda_id_fkey"
    FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "hemovida_convocacao_agenda_id_idx"
    ON "hemovida_convocacao"("agenda_id");

ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "agenda_id" INTEGER;
ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_conv_auto_config_agenda_id_fkey";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_conv_auto_config_agenda_id_fkey"
    FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "captacao_conv_auto_config_agenda_id_idx"
    ON "captacao_convocacao_auto_config"("agenda_id");

COMMIT;
