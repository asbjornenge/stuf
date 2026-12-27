/**
 * One client's bad request, or a database restart, must not take the server
 * down for everyone.
 *
 *   TEST_DATABASE_URL=postgresql://... npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = DATABASE_URL ? false : 'TEST_DATABASE_URL not set';
let server, url;

const call = async (path, { token, body, method = body ? 'POST' : 'GET' } = {}) => {
  const res = await fetch(url + path, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...(token && { Authorization: `Bearer ${token}` }) },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

before(async () => {
  if (skip) return;
  const probe = createServer().listen(0);
  await new Promise(r => probe.once('listening', r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  url = `http://localhost:${port}`;
  server = spawn('node', ['index.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, DATABASE_URL, PORT: String(port), MODE: 'multi', PAYMENTS_ENABLED: 'false', SENTRY_DSN: '' },
    stdio: 'ignore',
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(url)).ok) break; } catch { if (i > 100) throw new Error('sync server did not start'); }
    await new Promise(r => setTimeout(r, 100));
  }
});

after(() => { server?.kill(); });

test('bad requests get an answer and do no harm', { skip }, async () => {
  const token = randomUUID();
  const { body } = await call('/api/spaces', { body: {} });
  assert.equal((await call('/api/pair', { body: { pairingToken: body.pairingToken, deviceToken: token } })).status, 200);

  assert.equal((await call('/api/push/reminder', { token, body: { taskId: '1', title: 'x', notifyAt: 4e15 } })).status, 400);
  assert.equal((await call('/api/push/reminder', { token, body: { taskId: '1', notifyAt: 'soon' } })).status, 400);
  assert.equal((await call('/api/pair', { body: '{not json' })).status, 400);
  for (const path of ['/api/spaces/not-a-uuid', '/s/not-a-uuid', '/shared/not-a-uuid', `/shared/${randomUUID()}`]) {
    assert.equal((await call(path)).status, 404, path);
  }
  // Pairing twice with the same device token breaks a unique constraint.
  const { body: invite } = await call('/api/invite', { token, body: {} });
  assert.equal((await call('/api/pair/invite', { body: { inviteToken: invite.inviteToken, deviceToken: token } })).status, 500);

  assert.equal((await call('/api/space-info', { token })).status, 200);
  assert.equal(server.exitCode, null);
});

test('only sends push messages to the services of browsers', { skip }, async () => {
  const token = randomUUID();
  const { body } = await call('/api/spaces', { body: {} });
  await call('/api/pair', { body: { pairingToken: body.pairingToken, deviceToken: token } });
  const subscribe = async (endpoint) =>
    (await call('/api/push/subscribe', { token, body: { subscription: { endpoint, keys: { p256dh: 'p', auth: 'a' } } } })).status;
  for (const good of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/x', 'https://jmt17.google.com/fcm/send/x']) {
    assert.equal(await subscribe(good), 200, good);
  }
  for (const bad of ['https://localhost/x', 'http://fcm.googleapis.com/x', 'https://10.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://evilpush.apple.com/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'nonsense', null]) {
    assert.equal(await subscribe(bad), 400, String(bad));
  }
});

test('survives losing its database connections', { skip }, async () => {
  const token = randomUUID();
  const { body } = await call('/api/spaces', { body: {} });
  await call('/api/pair', { body: { pairingToken: body.pairingToken, deviceToken: token } });

  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()');
  await admin.end();
  await new Promise(r => setTimeout(r, 300));

  assert.equal(server.exitCode, null, 'the server went down');
  assert.equal((await call('/api/space-info', { token })).status, 200);
});

test('deletes a space a year after its paid sync ended, and nothing else', { skip }, async () => {
  const db = new pg.Client(DATABASE_URL);
  await db.connect();
  const cases = {
    'canceled long ago': ["stripe_subscription_id, active, subscription_status, ended_at", "'sub_a', false, 'canceled', now() - interval '13 months'"],
    'prepaid, ran out long ago': ['prepaid_token_hash, redeemed_at, expires_at', "'h1', 1, extract(epoch FROM now() - interval '13 months')::int"],
    'canceled lately': ["stripe_subscription_id, active, subscription_status, ended_at", "'sub_b', false, 'canceled', now() - interval '11 months'"],
    'prepaid, ran out lately': ['prepaid_token_hash, redeemed_at, expires_at', "'h2', 1, extract(epoch FROM now() - interval '11 months')::int"],
    'paying': ['stripe_subscription_id, active, created_at', "'sub_c', true, 1"],
    'never sold token': ['prepaid_token_hash, created_at', "'h3', 1"],
    'from before payments': ['created_at', '1'],
    'inactive, end unknown': ['stripe_subscription_id, active', "'sub_d', false"],
  };
  const ids = {};
  for (const [name, [columns, values]] of Object.entries(cases)) {
    ids[name] = (await db.query(`INSERT INTO spaces (${columns}) VALUES (${values}) RETURNING id`)).rows[0].id;
    await db.query("INSERT INTO devices (space_id, token_hash) VALUES ($1, $2)", [ids[name], randomUUID()]);
    await db.query("INSERT INTO changes (space_id, data) VALUES ($1, 'x')", [ids[name]]);
    await db.query("INSERT INTO config (space_id, key, value) VALUES ($1, 'snapshot', 'x')", [ids[name]]);
    await db.query("INSERT INTO reminders (space_id, task_id, notify_at) VALUES ($1, 't', 1)", [ids[name]]);
  }
  await db.query("INSERT INTO checkout_claims (subscription_id, space_id) VALUES ('sub_a', $1)", [ids['canceled long ago']]);

  process.env.DATABASE_URL = DATABASE_URL;
  const { deleteLongEndedSpaces, closeDB } = await import('../db.js');
  const deleted = await deleteLongEndedSpaces();
  await closeDB();
  assert.deepEqual(deleted.sort(), [ids['canceled long ago'], ids['prepaid, ran out long ago']].sort());
  for (const [name, id] of Object.entries(ids)) {
    const left = (await db.query('SELECT (SELECT count(*) FROM spaces WHERE id = $1) + (SELECT count(*) FROM changes WHERE space_id = $1) AS n', [id])).rows[0].n;
    assert.equal(Number(left), deleted.includes(id) ? 0 : 2, name);
  }
  assert.equal((await db.query("SELECT space_id FROM checkout_claims WHERE subscription_id = 'sub_a'")).rows[0].space_id, null);
  await db.end();
});
