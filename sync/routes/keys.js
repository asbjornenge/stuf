import { Router } from 'express';
import { createPurchasedKey, revokePurchasedKey } from '../db.js';
import { createKeyCheckout, verifyKeyCheckout, withdrawKey, KEY_DAYS } from '../payments.js';

const router = Router();

// Start buying a prepaid key. Returns the address of the checkout page.
router.post('/checkout', async (req, res) => {
  const session = await createKeyCheckout(req.body || {});
  res.json({ sessionUrl: session.url });
});

// The key a completed checkout paid for. The checkout id is known only to the
// buyer. Asking again gives the same key.
router.get('/:sessionId', async (req, res) => {
  const purchase = await verifyKeyCheckout(req.params.sessionId);
  const key = await createPurchasedKey({ ...purchase, days: KEY_DAYS });
  if (!key) return res.status(410).json({ error: 'This key can no longer be shown. Contact support@stufapp.net.' });
  res.set('Cache-Control', 'no-store');
  res.json({ token: purchase.token, days: KEY_DAYS, redeemed: Boolean(key.redeemed_at), withdrawUntil: purchase.withdrawUntil });
});

// Change of mind within 14 days: money back, and the key stops working.
router.post('/:sessionId/withdraw', async (req, res) => {
  const { paymentIntent } = await withdrawKey(req.params.sessionId);
  await revokePurchasedKey(paymentIntent);
  res.json({ ok: true });
});

export default router;
