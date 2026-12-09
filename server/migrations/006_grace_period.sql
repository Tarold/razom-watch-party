-- Room setting: how many seconds a member whose connection dropped still counts as present
-- before the others are told they left (0, 10, 30 or 60). 0 announces it at once.
ALTER TABLE room_settings ADD COLUMN IF NOT EXISTS grace_period_sec INTEGER NOT NULL DEFAULT 0
    CHECK (grace_period_sec IN (0, 10, 30, 60));
