-- Purchases the buyer has withdrawn from. Stored before anything else happens,
-- so that neither the confirmation nor the refund is lost if mail or Stripe is
-- down: what is not done yet is tried again.
CREATE TABLE IF NOT EXISTS withdrawals (
  id SERIAL PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE,      -- checkout session (key) or subscription
  kind TEXT NOT NULL,                 -- 'key' or 'subscription'
  payment_intents TEXT[] NOT NULL,
  bought_at TIMESTAMPTZ NOT NULL,
  amount INTEGER,                     -- in the smallest unit of the currency
  currency TEXT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  statement TEXT NOT NULL,            -- as the buyer confirmed it
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,           -- when the confirmation was mailed
  refunded_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0
);
