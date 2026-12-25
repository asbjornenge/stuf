-- Prepaid spaces: sold as a one-time token instead of a Stripe subscription.
-- Only the token's hash is stored, and it is kept after redemption so that a
-- refunded token can be traced to its space and revoked.
-- The period starts when the token is redeemed, not when it is created.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS prepaid_token_hash TEXT;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS prepaid_days INTEGER;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS redeemed_at INTEGER;
-- NULL = never expires (self-hosted spaces and Stripe subscriptions).
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS expires_at INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS spaces_prepaid_token_unique
  ON spaces (prepaid_token_hash) WHERE prepaid_token_hash IS NOT NULL;
