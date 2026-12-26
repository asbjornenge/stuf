// Changing your mind within 14 days (Directive 2011/83/EU art. 11a, and
// angrerettloven). The buyer gets a confirmation by mail at once, whatever
// happens with the refund.
import * as Sentry from '@sentry/node';
import { addWithdrawal, getOpenWithdrawals, countWithdrawalAttempt, markWithdrawal } from './db.js';
import { sendMail } from './mail.js';
import { refundAll, endSubscription } from './payments.js';

const PRODUCT = { key: 'a stuf key for an agent', subscription: 'stuf Sync & Backup' };

const day = (date) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(date);
const moment = (date) => `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'medium', timeZone: 'UTC' }).format(date)} UTC`;

export const statementFor = (kind, boughtAt) => `I withdraw from my contract for ${PRODUCT[kind]}, bought on ${day(boughtAt)}.`;

export class InvalidWithdrawal extends Error {
  status = 400;
}

// What the buyer has to tell us, and nothing more. No reason is asked for.
export function readForm(body) {
  const name = typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  if (!name || name.length > 200) throw new InvalidWithdrawal('Write your name.');
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email) || email.length > 254) {
    throw new InvalidWithdrawal('Write the email address we should send the confirmation to.');
  }
  return { name, email };
}

const confirmation = (w) => ({
  to: w.email,
  subject: 'We have received your withdrawal',
  text: `You have withdrawn from your purchase of ${PRODUCT[w.kind]}.

Name: ${w.name}
Order: ${w.order_id}, bought ${day(w.bought_at)}
Your message: ${w.statement}
Received: ${moment(w.received_at)}

We refund the full amount within 14 days, to the card or account you paid with.

Surf Labs AS, support@stufapp.net
`,
});

// Do what is left to do for one withdrawal. Each part is tried on its own.
async function process(w) {
  const parts = [
    ['confirmed_at', () => sendMail(confirmation(w))],
    ['refunded_at', async () => {
      for (const paymentIntent of w.payment_intents) await refundAll(paymentIntent);
      if (w.kind === 'subscription') await endSubscription(w.order_id);
    }],
  ];
  const errors = [];
  for (const [column, act] of parts) {
    if (w[column]) continue;
    try {
      await act();
      await markWithdrawal(w.id, column);
    } catch (err) {
      errors.push(err);
      console.warn(`Withdrawal ${w.id}, ${column}: ${err.message}`);
    }
  }
  if (errors.length === 0) return;
  // Tell us the first time and then about once an hour, not every minute.
  if (await countWithdrawalAttempt(w.id) % 60 === 1) {
    for (const err of errors) Sentry.captureException(err, { tags: { context: 'withdrawal' }, extra: { withdrawal: w.id } });
  }
}

// Register a withdrawal and act on it. Repeating it changes nothing.
export async function withdraw(purchase, form) {
  const w = await addWithdrawal({ ...purchase, ...form, statement: statementFor(purchase.kind, purchase.boughtAt) });
  await process(w);
  return { receivedAt: w.received_at.toISOString(), email: w.email };
}

export async function finishWithdrawals() {
  for (const w of await getOpenWithdrawals()) await process(w);
}
