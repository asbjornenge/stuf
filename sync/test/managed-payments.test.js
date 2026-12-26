/**
 * Managed Payments, buying keys, and Stripe's webhooks, against a fake Stripe.
 *
 *   TEST_DATABASE_URL=postgresql://... npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = DATABASE_URL ? false : 'TEST_DATABASE_URL not set';
const WEBHOOK_SECRET = 'whsec_test';

const sessions = new Map();
let created = null;
let calls = [];
let stripe, server, url;

const call = async (path, { body, token, headers } = {}) => {
  const res = await fetch(url + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const webhook = (type, object) => {
  const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: 'event', type, data: { object } });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return call('/api/stripe/webhook', { body: payload, headers: { 'stripe-signature': signature } });
};

const id = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

const now = () => Math.floor(Date.now() / 1000);

function keySession(extra = {}) {
  const session = {
    id: id('cs_test'), created: now(), payment_status: 'paid', metadata: { purchase: 'prepaid-key' },
    customer_details: { address: { country: 'NO' } },
    payment_intent: { id: id('pi'), latest_charge: { refunded: false } }, ...extra,
  };
  sessions.set(session.id, session);
  return session;
}

before(async () => {
  if (skip) return;
  stripe = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    const path = new URL(req.url, 'http://x').pathname;
    calls.push(`${req.method} ${path} ${body}`);
    if (path === '/v1/refunds') return res.end('{"id":"re_1"}');
    if (req.method === 'DELETE') return res.end('{}');
    if (req.method === 'POST') {
      created = new URLSearchParams(body);
      return res.end(JSON.stringify({ id: 'cs_new', url: 'https://checkout.test' }));
    }
    const session = sessions.get(new URL(req.url, 'http://x').pathname.split('/').pop());
    if (!session) { res.statusCode = 404; return res.end('{"error":{"message":"No such session"}}'); }
    res.end(JSON.stringify(session));
  }).listen(0, '127.0.0.1');
  await new Promise(r => stripe.once('listening', r));
  const probe = createServer().listen(0);
  await new Promise(r => probe.once('listening', r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  url = `http://localhost:${port}`;
  server = spawn('node', ['--import', './test/fake-stripe.js', 'index.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env, DATABASE_URL, PORT: String(port), MODE: 'multi', PAYMENTS_ENABLED: 'true', SENTRY_DSN: '',
      STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_PRICE_ID: 'price_year', STRIPE_KEY_PRICE_ID: 'price_key',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_MANAGED_PAYMENTS: 'true', KEY_SECRET: 'test-secret',
      SITE_URL: 'https://site.test/', FAKE_STRIPE_PORT: String(stripe.address().port),
    },
    stdio: 'ignore',
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(url)).ok) break; } catch { if (i > 100) throw new Error('sync server did not start'); }
    await new Promise(r => setTimeout(r, 100));
  }
});

after(() => { server?.kill(); stripe?.close(); stripe?.closeAllConnections(); });

test('sells only where Stripe takes care of the tax', { skip }, async () => {
  const { countries } = (await call('/api/checkout/countries')).body;
  for (const c of ['NO', 'DE', 'GB', 'US', 'IN']) assert.ok(countries.includes(c), c);
  for (const c of ['BR', 'CL', 'RU', 'KP']) assert.ok(!countries.includes(c), c);

  const buy = (country) => call('/api/spaces/checkout', { body: { successUrl: 'https://a.test', cancelUrl: 'https://b.test', country, startNow: true } });
  created = null;
  assert.equal((await buy('BR')).status, 400);
  assert.match((await buy(undefined)).body.error, /country/);
  assert.equal(created, null, 'nothing may reach Stripe');

  assert.equal((await buy('DE')).status, 200);
  assert.equal(created.get('managed_payments[enabled]'), 'true');
  assert.equal(created.get('automatic_tax[enabled]'), null); // not allowed together
  assert.equal(created.get('mode'), 'subscription');
});

test('a key is bought once, for one year, and is the same when asked for again', { skip }, async () => {
  assert.equal((await call('/api/keys/checkout', { body: { country: 'BR', startNow: true } })).status, 400);
  assert.equal((await call('/api/keys/checkout', { body: { country: 'SE', startNow: true } })).body.sessionUrl, 'https://checkout.test');
  assert.equal(created.get('mode'), 'payment');
  assert.equal(created.get('line_items[0][price]'), 'price_key');
  assert.equal(created.get('success_url'), 'https://site.test/agents/key/?session_id={CHECKOUT_SESSION_ID}');

  const session = keySession();
  const answers = await Promise.all(Array.from({ length: 5 }, () => call(`/api/keys/${session.id}`)));
  assert.deepEqual(answers.map(a => a.status), Array(5).fill(200));
  const { token, redeemed } = answers[0].body;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(new Set(answers.map(a => a.body.token)).size, 1);
  assert.equal(redeemed, false);
  assert.notEqual((await call(`/api/keys/${keySession().id}`)).body.token, token);

  const deviceToken = randomUUID();
  assert.equal((await call('/api/pair', { body: { pairingToken: token, deviceToken } })).status, 200);
  const info = (await call('/api/space-info', { token: deviceToken })).body;
  assert.ok(Math.abs((info.expiresAt - Date.now()) / 86400000 - 365) < 0.1);
  assert.equal((await call(`/api/keys/${session.id}`)).body.redeemed, true);
});

test('no key without a completed purchase of a key', { skip }, async () => {
  const status = async (session) => (await call(`/api/keys/${session.id}`)).status;
  assert.equal(await status({ id: 'cs_test_unknown' }), 404);
  assert.equal(await status({ id: 'nonsense' }), 404);
  assert.equal(await status(keySession({ payment_status: 'unpaid' })), 402);
  assert.equal(await status(keySession({ metadata: {} })), 404); // bought something else
  assert.equal(await status(keySession({ payment_intent: { id: 'pi_r', latest_charge: { refunded: true } } })), 410);
  // Nor does buying a key give a subscription space on top.
  assert.equal((await call('/api/spaces', { body: { sessionId: keySession().id } })).status, 402);
});

test('a refund takes the key back', { skip }, async () => {
  const session = keySession();
  const { token } = (await call(`/api/keys/${session.id}`)).body;
  const deviceToken = randomUUID();
  await call('/api/pair', { body: { pairingToken: token, deviceToken } });
  const active = async () => (await call('/api/space-info', { token: deviceToken })).body.active;

  await webhook('charge.refunded', { id: 'ch_1', object: 'charge', refunded: false, payment_intent: session.payment_intent.id });
  assert.equal(await active(), true, 'part of the money back is not a refund');
  assert.equal((await webhook('charge.refunded', { id: 'ch_1', object: 'charge', refunded: true, payment_intent: session.payment_intent.id })).status, 200);
  assert.equal(await active(), false);
  assert.equal((await call(`/api/keys/${session.id}`)).status, 410);
});

test('webhooks follow the subscription', { skip }, async () => {
  const subscription = id('sub');
  const session = { id: id('cs_test'), payment_status: 'paid', customer: 'cus_1', subscription: { id: subscription, status: 'active' } };
  sessions.set(session.id, session);
  const { pairingToken } = (await call('/api/spaces', { body: { sessionId: session.id } })).body;
  const deviceToken = randomUUID();
  await call('/api/pair', { body: { pairingToken, deviceToken } });
  const space = async () => (await call('/api/space-info', { token: deviceToken })).body;
  const invoice = { id: 'in_1', object: 'invoice', parent: { subscription_details: { subscription } } };

  await webhook('invoice.payment_failed', invoice);
  assert.equal((await space()).active, true, 'Stripe tries the card again; keep syncing');
  await webhook('customer.subscription.deleted', { id: subscription, object: 'subscription' });
  assert.equal((await space()).active, false);
  await webhook('invoice.paid', invoice);
  assert.equal((await space()).active, true);

  const forged = await call('/api/stripe/webhook', { body: '{}', headers: { 'stripe-signature': 't=1,v1=00' } });
  assert.equal(forged.status, 400);
});

test('asks the buyer to start right away, and remembers it', { skip }, async () => {
  created = null;
  assert.match((await call('/api/keys/checkout', { body: { country: 'NO' } })).body.error, /start right away/);
  assert.equal((await call('/api/spaces/checkout', { body: { successUrl: 'https://a.test', cancelUrl: 'https://b.test', country: 'NO' } })).status, 400);
  assert.equal(created, null);
  await call('/api/keys/checkout', { body: { country: 'NO', startNow: true } });
  assert.ok(Date.parse(created.get('metadata[start_now]')) > Date.now() - 60000);
  assert.equal(created.get('metadata[purchase]'), 'prepaid-key');
});

test('a key can be withdrawn from for 14 days', { skip }, async () => {
  const session = keySession();
  const { token, withdrawUntil } = (await call(`/api/keys/${session.id}`)).body;
  assert.ok(withdrawUntil > Date.now() + 14 * 86400000);
  const deviceToken = randomUUID();
  await call('/api/pair', { body: { pairingToken: token, deviceToken } });

  calls = [];
  assert.equal((await call(`/api/keys/${session.id}/withdraw`, { body: {} })).status, 200);
  assert.ok(calls.some(c => c.startsWith('POST /v1/refunds') && c.includes(session.payment_intent.id)));
  assert.equal((await call('/api/space-info', { token: deviceToken })).body.active, false);

  const old = keySession({ created: now() - 16 * 86400 });
  calls = [];
  assert.equal((await call(`/api/keys/${old.id}`)).body.withdrawUntil, null);
  assert.equal((await call(`/api/keys/${old.id}/withdraw`, { body: {} })).status, 403);
  assert.ok(!calls.some(c => c.includes('refunds')));
});

test('a subscription can be withdrawn from for 14 days', { skip }, async () => {
  const buy = async (created) => {
    const sub = {
      id: id('sub'), status: 'active', created, items: { data: [{ current_period_end: now() + 86400 * 300 }] },
      latest_invoice: { payments: { data: [{ status: 'paid', payment: { type: 'payment_intent', payment_intent: id('pi') } }] } },
    };
    sessions.set(sub.id, sub);
    const session = { id: id('cs_test'), payment_status: 'paid', customer: 'cus_1', subscription: sub };
    sessions.set(session.id, session);
    const { pairingToken } = (await call('/api/spaces', { body: { sessionId: session.id } })).body;
    const token = randomUUID();
    await call('/api/pair', { body: { pairingToken, deviceToken: token } });
    return { sub, token, info: async () => (await call('/api/space-info', { token })).body };
  };

  const fresh = await buy(now());
  assert.ok((await fresh.info()).subscription.withdrawUntil > Date.now());
  assert.equal((await call('/api/subscription/withdraw', { body: {} })).status, 401);
  calls = [];
  assert.equal((await call('/api/subscription/withdraw', { token: fresh.token, body: {} })).status, 200);
  assert.ok(calls.some(c => c.startsWith('POST /v1/refunds') && c.includes(fresh.sub.latest_invoice.payments.data[0].payment.payment_intent)));
  assert.ok(calls.some(c => c.startsWith(`DELETE /v1/subscriptions/${fresh.sub.id}`)));
  assert.equal((await fresh.info()).active, false);

  const old = await buy(now() - 40 * 86400);
  assert.equal((await old.info()).subscription.withdrawUntil, null);
  assert.equal((await call('/api/subscription/withdraw', { token: old.token, body: {} })).status, 403);
  assert.equal((await old.info()).active, true);
});
