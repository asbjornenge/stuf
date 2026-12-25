-- One paid checkout pays for one space. Each checkout creates its own
-- subscription, so claiming the subscription id stops a session from being
-- used again. Kept separate from spaces, where a renewal overwrites the id.
CREATE TABLE IF NOT EXISTS checkout_claims (
  subscription_id TEXT PRIMARY KEY,
  space_id UUID NOT NULL REFERENCES spaces(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO checkout_claims (subscription_id, space_id)
  SELECT stripe_subscription_id, id FROM spaces
  WHERE stripe_subscription_id IS NOT NULL
  ORDER BY created_at
  ON CONFLICT DO NOTHING;
