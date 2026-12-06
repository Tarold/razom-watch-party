-- The auto_sync_url room setting was never used by the extension: rooms follow videos on their own.
ALTER TABLE room_settings DROP COLUMN IF EXISTS auto_sync_url;
