-- When sync ended, so that what is left can be deleted a year later, as the
-- privacy notice says. Prepaid periods that run out have expires_at already.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;
-- A claim outlives its space: a checkout must not be used again.
ALTER TABLE checkout_claims ALTER COLUMN space_id DROP NOT NULL;
