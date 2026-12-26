-- Prepaid tokens bought directly, without the app. The checkout finds the
-- token again when the buyer reloads the page; the payment finds it on refund.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS checkout_session TEXT;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS payment_intent TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS spaces_checkout_session_unique
  ON spaces (checkout_session) WHERE checkout_session IS NOT NULL;
CREATE INDEX IF NOT EXISTS spaces_payment_intent
  ON spaces (payment_intent) WHERE payment_intent IS NOT NULL;
