-- Room setting: pause the room while a member whose connection dropped is away (after the
-- grace period), and resume with the start countdown when they are back. Off by default.
ALTER TABLE room_settings ADD COLUMN IF NOT EXISTS pause_when_member_drops BOOLEAN NOT NULL DEFAULT false;
