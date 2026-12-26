import { createHmac } from 'crypto';
import * as Sentry from '@sentry/node';
import Stripe from 'stripe';
import {
  STRIPE_SECRET_KEY, STRIPE_PRICE_ID, STRIPE_WEBHOOK_SECRET, STRIPE_MANAGED_PAYMENTS,
  STRIPE_KEY_PRICE_ID, KEY_SECRET, SITE_URL,
} from './config.js';
import { COVERED_COUNTRIES } from './countries.js';

let stripe = null;
if (STRIPE_SECRET_KEY) {
  stripe = new Stripe(STRIPE_SECRET_KEY);
}

// An error the buyer should see.
class PaymentError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// With Managed Payments Stripe is the seller and handles tax, but not in every
// country, and its checkout cannot be limited to those. So we ask first.
export const checkoutCountries = () => (STRIPE_MANAGED_PAYMENTS ? [...COVERED_COUNTRIES] : null);

function taxOptions(country) {
  if (!STRIPE_MANAGED_PAYMENTS) return { automatic_tax: { enabled: true } };
  if (!country) throw new PaymentError('Choose your country first. If you cannot, reload the page to get the latest version.', 400);
  if (!COVERED_COUNTRIES.has(country)) throw new PaymentError('Sorry, we cannot sell to your country yet.', 400);
  return { managed_payments: { enabled: true } };
}

// The buyer may still enter another address. The sale stands, but whoever does
// the accounts has to know.
function reportUncoveredSale(session) {
  const country = session.customer_details?.address?.country;
  if (!STRIPE_MANAGED_PAYMENTS || !country || COVERED_COUNTRIES.has(country)) return;
  console.warn(`Sale outside the covered countries: ${country}, checkout ${session.id}`);
  Sentry.captureMessage('Sale outside the covered countries', { extra: { country, checkout: session.id } });
}

// --- Subscriptions ---

export async function createCheckoutSession(successUrl, cancelUrl, country) {
  if (!stripe) throw new Error('Payments not configured');
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
    ...taxOptions(country),
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
  return session;
}

export async function verifyCheckoutSession(sessionId) {
  if (!stripe) throw new Error('Payments not configured');
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['subscription'] });
  if (session.payment_status !== 'paid' || !session.subscription) return null;
  // An old session stays "paid" forever, also after its subscription has ended.
  if (session.subscription.status === 'canceled') return null;
  reportUncoveredSale(session);
  return { customerId: session.customer, subscriptionId: session.subscription.id };
}

export function constructWebhookEvent(body, signature) {
  if (!stripe) throw new Error('Payments not configured');
  return stripe.webhooks.constructEvent(body, signature, STRIPE_WEBHOOK_SECRET);
}

export async function getSubscriptionDetails(subscriptionId) {
  if (!stripe || !subscriptionId) return null;
  try {
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const periodEnd = sub.current_period_end || sub.items?.data?.[0]?.current_period_end;
    return {
      currentPeriodEnd: periodEnd ? periodEnd * 1000 : null,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
    };
  } catch { return null; }
}

export async function cancelSubscription(subscriptionId) {
  if (!stripe) throw new Error('Payments not configured');
  return stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
}

// --- Keys: one prepaid year, bought once, for an agent to redeem ---

export const KEY_DAYS = 365;
const KEY_PURCHASE = 'prepaid-key';

export const keysForSale = () => Boolean(stripe && STRIPE_KEY_PRICE_ID && KEY_SECRET);

export async function createKeyCheckout(country) {
  if (!keysForSale()) throw new PaymentError('Keys are not for sale right now.', 403);
  return stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [{ price: STRIPE_KEY_PRICE_ID, quantity: 1 }],
    metadata: { purchase: KEY_PURCHASE },
    ...taxOptions(country),
    success_url: `${SITE_URL}/agents/key/?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE_URL}/agents/buy/`,
  });
}

// The token a checkout paid for. It follows from the checkout's id and our own
// secret, so it can be shown again although only its hash is stored.
export async function verifyKeyCheckout(sessionId) {
  if (!keysForSale()) throw new PaymentError('Keys are not for sale right now.', 403);
  if (!/^cs_[A-Za-z0-9_-]+$/.test(sessionId)) throw new PaymentError('Unknown purchase.', 404);
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent.latest_charge'] });
  } catch (err) {
    if (err.statusCode === 404) throw new PaymentError('Unknown purchase.', 404);
    throw err;
  }
  if (session.metadata?.purchase !== KEY_PURCHASE) throw new PaymentError('Unknown purchase.', 404);
  if (session.payment_status !== 'paid') throw new PaymentError('The payment is not completed yet.', 402);
  if (session.payment_intent?.latest_charge?.refunded) throw new PaymentError('This purchase has been refunded.', 410);
  reportUncoveredSale(session);
  return {
    token: createHmac('sha256', KEY_SECRET).update(session.id).digest('hex'),
    sessionId: session.id,
    paymentIntent: session.payment_intent?.id || null,
  };
}
