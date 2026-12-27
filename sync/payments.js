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

// With Managed Payments Stripe handles the tax for our sales, but not in every
// country, and its checkout cannot be limited to those. So we ask first.
export const checkoutCountries = () => (STRIPE_MANAGED_PAYMENTS ? [...COVERED_COUNTRIES] : null);

function taxOptions(country) {
  if (!STRIPE_MANAGED_PAYMENTS) return { automatic_tax: { enabled: true } };
  if (!country) throw new PaymentError('Choose your country first. If you cannot, reload the page to get the latest version.', 400);
  if (!COVERED_COUNTRIES.has(country)) throw new PaymentError('Sorry, we cannot sell to your country yet.', 400);
  return { managed_payments: { enabled: true } };
}

// Managed Payments is off unless each checkout asks for it, and without it we
// would owe the tax ourselves. So never hand out a checkout that lacks it.
async function createCheckout(params) {
  const session = await stripe.checkout.sessions.create(params);
  if (STRIPE_MANAGED_PAYMENTS && session.managed_payments?.enabled !== true) {
    await stripe.checkout.sessions.expire(session.id).catch(() => {});
    throw new Error(`Checkout ${session.id} was made without Managed Payments`);
  }
  return session;
}

// Sync starts at once, within the 14 days in which the buyer can change their
// mind. The law wants them to have asked for that, so keep a record of it.
function consent(startNow) {
  if (!STRIPE_MANAGED_PAYMENTS) return {};
  if (startNow !== true) throw new PaymentError('Confirm that you want to start right away. If you cannot, reload the page to get the latest version.', 400);
  return { start_now: new Date().toISOString() };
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

export async function createCheckoutSession(successUrl, cancelUrl, { country, startNow } = {}) {
  if (!stripe) throw new Error('Payments not configured');
  return createCheckout({
    mode: 'subscription',
    line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
    ...taxOptions(country),
    metadata: consent(startNow),
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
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
      withdrawUntil: withdrawUntil(sub.created),
    };
  } catch { return null; }
}

export async function cancelSubscription(subscriptionId) {
  if (!stripe) throw new Error('Payments not configured');
  return stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
}

// --- Changing your mind ---

// 14 days after the day of the purchase, whatever the time zone.
const WITHDRAW_SECONDS = 15 * 24 * 60 * 60;

// When the right to withdraw ends, in ms, or null when it has.
function withdrawUntil(created) {
  const until = (created + WITHDRAW_SECONDS) * 1000;
  return until > Date.now() ? until : null;
}

const TOO_LATE = 'The 14 days have passed. Write to support@stufapp.net if something is wrong.';

// Pay everything back. Safe to repeat.
export async function refundAll(paymentIntent) {
  try {
    await stripe.refunds.create({ payment_intent: paymentIntent }, { idempotencyKey: `withdraw-${paymentIntent}` });
  } catch (err) {
    if (err.code !== 'charge_already_refunded') throw err;
  }
}

// End a subscription now, not at the end of the year. Safe to repeat.
export async function endSubscription(subscriptionId) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  if (sub.status !== 'canceled') await stripe.subscriptions.cancel(subscriptionId);
}

// What is needed to withdraw from a purchase. Throws when it is too late.
export async function getSubscriptionPurchase(subscriptionId) {
  if (!stripe) throw new Error('Payments not configured');
  const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice.payments'] });
  if (!withdrawUntil(sub.created)) throw new PaymentError(TOO_LATE, 403);
  const invoice = sub.latest_invoice;
  const paymentIntents = (invoice?.payments?.data || [])
    .filter(p => p.status === 'paid' && p.payment?.payment_intent)
    .map(p => p.payment.payment_intent.id || p.payment.payment_intent);
  if (paymentIntents.length === 0) throw new Error(`No payment to refund for ${subscriptionId}`);
  return {
    kind: 'subscription', orderId: sub.id, boughtAt: new Date(sub.created * 1000), paymentIntents,
    amount: invoice.amount_paid ?? null, currency: invoice.currency ?? null,
  };
}

export async function getKeyPurchase(sessionId) {
  const purchase = await verifyKeyCheckout(sessionId);
  if (!purchase.withdrawUntil) throw new PaymentError(TOO_LATE, 403);
  return {
    kind: 'key', orderId: purchase.sessionId, boughtAt: purchase.boughtAt, paymentIntents: [purchase.paymentIntent],
    amount: purchase.amount, currency: purchase.currency,
  };
}

// --- Keys: one prepaid year, bought once, for an agent to redeem ---

export const KEY_DAYS = 365;
const KEY_PURCHASE = 'prepaid-key';

export const keysForSale = () => Boolean(stripe && STRIPE_KEY_PRICE_ID && KEY_SECRET);

export async function createKeyCheckout({ country, startNow } = {}) {
  if (!keysForSale()) throw new PaymentError('Keys are not for sale right now.', 403);
  return createCheckout({
    mode: 'payment',
    line_items: [{ price: STRIPE_KEY_PRICE_ID, quantity: 1 }],
    ...taxOptions(country),
    metadata: { purchase: KEY_PURCHASE, ...consent(startNow) },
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
    withdrawUntil: withdrawUntil(session.created),
    boughtAt: new Date(session.created * 1000),
    amount: session.amount_total ?? null,
    currency: session.currency ?? null,
  };
}
