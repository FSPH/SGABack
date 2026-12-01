-- Migration: add_video_playlist_youtube_loop
-- Created: 2026-08-18
-- Rollback:
--   ALTER TABLE "display_settings" DROP COLUMN "video_playlist";
--   ALTER TABLE "display_settings" DROP COLUMN "youtube_loop";

ALTER TABLE "display_settings" ADD COLUMN "video_playlist" TEXT;
ALTER TABLE "display_settings" ADD COLUMN "youtube_loop" BOOLEAN NOT NULL DEFAULT true;
