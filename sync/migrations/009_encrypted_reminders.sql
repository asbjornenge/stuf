-- The task's title, encrypted by the client like everything else. The server
-- passes it on in the push message and the receiving device decrypts it.
-- `title` is only used by clients from before this.
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS title_encrypted TEXT;
