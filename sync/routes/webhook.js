import { Router } from 'express';
import { getSpaceBySubscription, setSubscriptionStatus, revokePurchasedKey } from '../db.js';
import { constructWebhookEvent } from '../payments.js';

const router = Router();

// Invoices have named their subscription in different places over time.
const subscriptionOf = (invoice) => {
  const sub = invoice.parent?.subscription_details?.subscription || invoice.subscription;
  return sub?.id || sub || null;
};

async function setStatus(subscriptionId, status) {
  const space = subscriptionId && await getSpaceBySubscription(subscriptionId);
  if (space) await setSubscriptionStatus(space.id, status);
}

router.post('/', async (req, res) => {
  let event;
  try {
    event = constructWebhookEvent(req.body, req.headers['stripe-signature']);
  } catch (err) {
    console.warn('Webhook signature verification failed:', err.message);
    return res.status(400).send('Invalid signature');
  }

  const object = event.data.object;
  switch (event.type) {
    case 'invoice.paid':
      await setStatus(subscriptionOf(object), 'active');
      break;
    case 'invoice.payment_failed':
      await setStatus(subscriptionOf(object), 'past_due');
      break;
    case 'customer.subscription.deleted':
      await setStatus(object.id, 'canceled');
      break;
    case 'charge.refunded':
      // `refunded` is only true when all of it was paid back.
      if (object.refunded && object.payment_intent) await revokePurchasedKey(object.payment_intent);
      break;
  }

  res.json({ received: true });
});

export default router;
