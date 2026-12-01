-- Migration: add_operator_name_to_rooms
-- Created: 2026-08-19
-- Rollback:
--   ALTER TABLE "rooms" DROP COLUMN IF EXISTS "operator_name";

ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "operator_name" VARCHAR;
