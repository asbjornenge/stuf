/**
 * Checkout handling against a fake Stripe API.
 *
 *   TEST_DATABASE_URL=postgresql://... npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = DATABASE_URL ? false : 'TEST_DATABASE_URL not set';
const syncDir = fileURLToPath(new URL('..', import.meta.url));

const sessions = new Map();
let created = null; // body of the last checkout creation
let stripe, server, url;

function paidSession(status = 'active') {
  const id = `cs_${randomUUID()}`;
  sessions.set(id, { id, payment_status: 'paid', customer: 'cus_1', subscription: { id: `sub_${randomUUID()}`, status } });
  return id;
}

const post = async (path, body, token) => {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

async function pairedSpace(sessionId = paidSession()) {
  const { body } = await post('/api/spaces', { sessionId });
  const deviceToken = randomUUID();
  assert.equal((await post('/api/pair', { pairingToken: body.pairingToken, deviceToken })).status, 200);
  return { sessionId, spaceId: body.spaceId, deviceToken };
}

before(async () => {
  if (skip) return;
  stripe = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const u = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && u.pathname === '/v1/checkout/sessions') {
      created = new URLSearchParams(body);
      return res.end(JSON.stringify({ id: 'cs_new', url: 'https://checkout.test' }));
    }
    const session = sessions.get(u.pathname.split('/').pop());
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
    cwd: syncDir,
    env: {
      ...process.env, DATABASE_URL, PORT: String(port), MODE: 'multi', PAYMENTS_ENABLED: 'true', SENTRY_DSN: '',
      STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_PRICE_ID: 'price_test', FAKE_STRIPE_PORT: String(stripe.address().port),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(url)).ok) break; } catch { if (i > 100) throw new Error('sync server did not start'); }
    await new Promise(r => setTimeout(r, 100));
  }
});

after(() => {
  server?.kill();
  stripe?.close();
  stripe?.closeAllConnections();
});

test('checkout asks Stripe to calculate tax', { skip }, async () => {
  const res = await post('/api/spaces/checkout', { successUrl: 'https://a.test', cancelUrl: 'https://b.test' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(created.get('automatic_tax[enabled]'), 'true');
  assert.equal(created.get('mode'), 'subscription');
});

test('a paid session gives one space, however often it is sent', { skip }, async () => {
  const sessionId = paidSession();
  const all = await Promise.all(Array.from({ length: 6 }, () => post('/api/spaces', { sessionId })));
  assert.deepEqual(all.map(r => r.status), Array(6).fill(200));
  assert.equal(new Set(all.map(r => r.body.spaceId)).size, 1);
  assert.equal(new Set(all.map(r => r.body.pairingToken)).size, 1);

  await post('/api/pair', { pairingToken: all[0].body.pairingToken, deviceToken: randomUUID() });
  assert.equal((await post('/api/spaces', { sessionId })).status, 409);
});

test('a session cannot renew a second space', { skip }, async () => {
  const a = await pairedSpace();
  const b = await pairedSpace();
  assert.equal((await post('/api/renew/complete', { sessionId: a.sessionId }, b.deviceToken)).status, 409);

  const renewal = paidSession();
  assert.equal((await post('/api/renew/complete', { sessionId: renewal }, a.deviceToken)).status, 200);
  assert.equal((await post('/api/renew/complete', { sessionId: renewal }, a.deviceToken)).status, 200);
  assert.equal((await post('/api/renew/complete', { sessionId: renewal }, b.deviceToken)).status, 409);
  assert.equal((await post('/api/spaces', { sessionId: renewal })).status, 409);
});

test('a session whose subscription has ended is refused', { skip }, async () => {
  assert.equal((await post('/api/spaces', { sessionId: paidSession('canceled') })).status, 402);
});
