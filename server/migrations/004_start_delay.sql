-- Room setting: play/seek take effect this many milliseconds after they are sent, for everyone,
-- so every viewer has the stream buffered when playback starts. 0 disables it.
ALTER TABLE room_settings ADD COLUMN IF NOT EXISTS start_delay_ms INTEGER NOT NULL DEFAULT 1500;
