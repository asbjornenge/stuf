/**
 * Prepaid flow end to end, with the agent as the first device: real sync
 * server, real scripts, and the MCP server driven over stdio.
 *
 *   TEST_DATABASE_URL=postgresql://... npm test
 *
 * Use a disposable database.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = DATABASE_URL ? false : 'TEST_DATABASE_URL not set';
const mcpDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const syncDir = path.join(mcpDir, '..', 'sync');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stuf-prepaid-'));
const env = { ...process.env, DATABASE_URL, MODE: 'multi', PAYMENTS_ENABLED: 'true', STRIPE_SECRET_KEY: '', SENTRY_DSN: '' };

let server, port, url;
const clients = [];

async function startSync() {
  server = spawn('node', ['index.js'], { cwd: syncDir, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('sync server did not start');
}

function stopSync() {
  return new Promise(resolve => { server.once('exit', resolve); server.kill(); });
}

const script = (name, ...args) =>
  execFileSync('node', [`scripts/${name}.js`, ...args], { cwd: syncDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const createTokens = (count, days = 365) =>
  script('create-prepaid', '--count', String(count), '--days', String(days), '--yes').trim().split('\n');

async function agent(name) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transportEnv = { ...process.env, STUF_CONFIG_DIR: path.join(tmp, name) };
  for (const k of ['STUF_SERVER_URL', 'STUF_DEVICE_TOKEN', 'STUF_ENCRYPTION_KEY']) delete transportEnv[k];
  await client.connect(new StdioClientTransport({ command: 'node', args: [path.join(mcpDir, 'index.js')], env: transportEnv, stderr: 'ignore' }));
  clients.push(client);
  return {
    async call(tool, args = {}) {
      const r = await client.callTool({ name: tool, arguments: args });
      return { error: Boolean(r.isError), text: r.content[0].text, all: r.content.map(c => c.text).join('\n') };
    },
    close: () => client.close(),
    config: () => JSON.parse(fs.readFileSync(path.join(tmp, name, 'config.json'), 'utf8')),
  };
}

const spaceInfo = async (token) =>
  (await fetch(`${url}/api/space-info`, { headers: { Authorization: `Bearer ${token}` } })).json();

const daysLeft = async (a) => ((await spaceInfo(a.config().deviceToken)).expiresAt - Date.now()) / 86400000;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.1, `expected about ${expected} days, got ${actual}`);

async function expire(a) {
  const { spaceId } = await spaceInfo(a.config().deviceToken);
  execFileSync('node', ['--input-type=module', '-e', `
    import pg from 'pg';
    const c = new pg.Client(process.env.DATABASE_URL);
    await c.connect();
    await c.query('UPDATE spaces SET expires_at = 1 WHERE id = $1', ['${spaceId}']);
    await c.end();`], { cwd: syncDir, env });
}

before(async () => {
  if (skip) return;
  const probe = createServer().listen(0);
  await new Promise(r => probe.once('listening', r));
  port = probe.address().port;
  await new Promise(r => probe.close(r));
  url = `http://localhost:${port}`;
  await startSync();
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  if (server) await stopSync();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('scripts print clean delivery lines', { skip }, () => {
  const lines = createTokens(3);
  assert.equal(new Set(lines).size, 3);
  for (const line of lines) assert.match(line, /^[0-9a-f]{64} · https:\/\/stufapp\.net\/agents$/);
});

test('agent redeems a token as first device and manages tasks', { skip }, async () => {
  const [line] = createTokens(1, 30);
  const a = await agent('first');
  assert.match((await a.call('list_tasks')).text, /Not connected/);

  const redeemed = await a.call('redeem', { token: line, server_url: url });
  assert.equal(redeemed.error, false, redeemed.text);

  await a.call('add_task', { text: 'Buy milk', tags: ['home'] });
  await a.call('add_task', { text: 'Call dentist' });
  assert.equal((await a.call('complete_task', { text: 'Buy milk' })).error, false);
  assert.match((await a.call('list_tasks', { status: 'done' })).text, /Buy milk/);
  const active = (await a.call('list_tasks')).text;
  assert.match(active, /Call dentist/);
  assert.doesNotMatch(active, /Buy milk/);

  const info = await spaceInfo(a.config().deviceToken);
  const days = (info.expiresAt - Date.now()) / 86400000;
  assert.ok(days > 29.9 && days <= 30.01, `period starts at redemption, got ${days}`);

  // Survives a restart with only the saved credentials.
  await a.close();
  const again = await agent('first');
  assert.match((await again.call('list_tasks', { status: 'all' })).text, /Call dentist/);
});

test('a token works once', { skip }, async () => {
  const [line] = createTokens(1);
  const pair = (deviceToken) => fetch(`${url}/api/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingToken: line.split(' ')[0], deviceToken }),
  }).then(r => r.status);
  const results = await Promise.all(['a', 'b', 'c', 'd'].map(pair));
  assert.deepEqual([...results].sort(), [200, 403, 403, 403]);
  // The winner may repeat the call, in case it never saw the response.
  assert.equal(await pair(['a', 'b', 'c', 'd'][results.indexOf(200)]), 200);
});

test('invite carries what the app needs, and a second device can join', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('inviter');
  await a.call('redeem', { token: line, server_url: url });
  await a.call('add_task', { text: 'Shared task' });
  const res = await a.call('invite');
  assert.match(res.all, /REPLACES/);
  const invite = JSON.parse(res.text);
  assert.deepEqual(Object.keys(invite).sort(), ['encryptionKey', 'inviteToken', 'url']);

  const deviceToken = randomUUID();
  const paired = await fetch(`${invite.url}/api/pair/invite`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteToken: invite.inviteToken, deviceToken }),
  });
  assert.equal(paired.status, 200);
  fs.mkdirSync(path.join(tmp, 'second'));
  fs.writeFileSync(path.join(tmp, 'second', 'config.json'), JSON.stringify({ serverUrl: invite.url, deviceToken, encryptionKey: invite.encryptionKey }));
  const b = await agent('second');
  assert.match((await b.call('list_tasks')).text, /Shared task/);
});

test('a change made while the server is down is delivered later', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('offline');
  await a.call('redeem', { token: line, server_url: url });
  await stopSync();
  const failed = await a.call('add_task', { text: 'Made offline' });
  assert.equal(failed.error, true);
  assert.match(failed.text, /Do not repeat/);
  await startSync();
  await a.call('add_task', { text: 'Made online' });
  await a.close();

  const list = (await (await agent('offline')).call('list_tasks')).text;
  assert.equal(list.match(/Made offline/g)?.length, 1, list);
  assert.match(list, /Made online/);
});

test('revoking blocks both redeemed and unused tokens', { skip }, async () => {
  const [used, unused] = createTokens(2);
  const a = await agent('revoked');
  await a.call('redeem', { token: used, server_url: url });

  script('revoke-prepaid', used); // dry run
  assert.equal((await a.call('add_task', { text: 'Still works' })).error, false);

  script('revoke-prepaid', used, '--yes');
  script('revoke-prepaid', unused, '--yes');
  assert.match((await a.call('add_task', { text: 'Too late' })).text, /expired or access was revoked/);
  assert.equal((await (await agent('unused')).call('redeem', { token: unused, server_url: url })).error, true);

  // The MCP server still starts and explains why.
  await a.close();
  assert.match((await (await agent('revoked')).call('list_tasks')).text, /expired or access was revoked/);
});

test('sync stops when the period ends', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('expired');
  await a.call('redeem', { token: line, server_url: url });
  await expire(a);
  assert.match((await a.call('add_task', { text: 'Too late' })).text, /expired/);
  assert.match((await a.call('invite')).text, /space_inactive/);
  assert.equal((await spaceInfo(a.config().deviceToken)).active, false);
});

test('a second token extends the space the agent already has', { skip }, async () => {
  const [first] = createTokens(1, 30);
  const [second, third] = createTokens(2, 365);
  const a = await agent('renewer');
  await a.call('redeem', { token: first, server_url: url });
  await a.call('add_task', { text: 'Kept' });
  const before = a.config();

  assert.equal((await a.call('redeem', { token: second })).error, false);
  near(await daysLeft(a), 395);
  assert.equal((await a.call('redeem', { token: second })).error, false); // retry
  near(await daysLeft(a), 395);
  assert.deepEqual(a.config(), before);

  // The used token opens nothing, neither for this agent nor for another.
  const b = await agent('other');
  assert.equal((await b.call('redeem', { token: second, server_url: url })).error, true);
  assert.equal((await b.call('redeem', { token: createTokens(1)[0], server_url: url })).error, false);
  assert.equal((await b.call('redeem', { token: second })).error, true);

  // After the period has ended, also from a fresh start.
  await expire(a);
  await a.close();
  const again = await agent('renewer');
  assert.match((await again.call('list_tasks')).text, /expired/);
  assert.equal((await again.call('redeem', { token: third })).error, false);
  near(await daysLeft(again), 365);
  assert.match((await again.call('list_tasks')).text, /Kept/);
});

test('one token used from two spaces at once extends only one', { skip }, async () => {
  const [t1, t2, shared] = createTokens(3, 10);
  const a = await agent('race-a');
  const b = await agent('race-b');
  await a.call('redeem', { token: t1, server_url: url });
  await b.call('redeem', { token: t2, server_url: url });
  await Promise.all([a.call('redeem', { token: shared }), b.call('redeem', { token: shared })]);
  near(await daysLeft(a) + await daysLeft(b), 30);
});

test('refunding one of several tokens removes only its days', { skip }, async () => {
  const [first] = createTokens(1, 30);
  const [second, third] = createTokens(2, 100);
  const a = await agent('refund');
  await a.call('redeem', { token: first, server_url: url });
  await a.call('redeem', { token: second });
  await a.call('redeem', { token: third });
  near(await daysLeft(a), 230);

  script('revoke-prepaid', second, '--yes');
  script('revoke-prepaid', second, '--yes'); // no effect the second time
  near(await daysLeft(a), 130);
  script('revoke-prepaid', first, '--yes'); // the token that opened the space
  near(await daysLeft(a), 100);
  assert.equal((await a.call('add_task', { text: 'Still paid for' })).error, false);
  script('revoke-prepaid', third, '--yes');
  assert.match((await a.call('add_task', { text: 'Too late' })).text, /expired or access was revoked/);
});

test('the process ends when the client disconnects, after finishing its work', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('exit');
  await a.call('redeem', { token: line, server_url: url });
  await a.close();

  const child = spawn('node', [path.join(mcpDir, 'index.js')], {
    env: { ...process.env, STUF_CONFIG_DIR: path.join(tmp, 'exit') }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  await new Promise(r => child.stdout.once('data', r));
  child.stdout.resume();
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'add_task', arguments: { text: 'Last words' } } });
  child.stdin.end();

  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  assert.equal(await exited, 0, 'process did not end by itself');
  clearTimeout(timer);
  assert.match((await (await agent('exit')).call('list_tasks')).text, /Last words/);
});

test('changes say which device made them, and the agent gets a name', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('marks');
  await a.call('redeem', { token: line, server_url: url });
  await a.call('add_task', { text: 'Marked' });
  const start = Date.now();
  await a.call('complete_task', { text: 'Marked' });

  const { deviceToken, encryptionKey } = a.config();
  const info = await spaceInfo(deviceToken);
  assert.equal(info.devices[0].name, 'test');

  const { changes } = await (await fetch(`${url}/api/changes?since=0`, { headers: { Authorization: `Bearer ${deviceToken}` } })).json();
  const { setEncryptionKey, decrypt } = await import('../crypto.js');
  const Automerge = await import('@automerge/automerge');
  await setEncryptionKey(encryptionKey);
  const raw = await Promise.all(changes.map(c => decrypt(c.data)));
  const messages = raw.map(c => JSON.parse(Automerge.decodeChange(c).message));
  assert.deepEqual(messages, ['redeem', 'add_task', 'complete_task'].map(op => ({ op, device: info.currentDeviceId })));
  const [task] = Automerge.applyChanges(Automerge.init(), raw)[0].todos;
  assert.equal(task.createdBy, info.currentDeviceId);
  assert.ok(task.completedAt >= start);
  assert.deepEqual({ ...task.completedBy }, { device: info.currentDeviceId, at: task.completedAt });
});

test('two sessions sharing one configuration stay connected and see each other', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('shared');
  await a.call('redeem', { token: line, server_url: url });
  const b = await agent('shared');

  // A third connection for the same device, to watch for being thrown out.
  const { default: WebSocket } = await import('ws');
  const ws = new WebSocket(`${url.replace('http', 'ws')}/api/ws?token=${a.config().deviceToken}`);
  await new Promise(r => ws.once('open', r));
  let closed = false;
  ws.once('close', () => { closed = true; });
  const c = await agent('shared');

  for (const [from, to, text] of [[a, b, 'From a'], [b, c, 'From b'], [c, a, 'From c']]) {
    await from.call('add_task', { text });
    await new Promise(r => setTimeout(r, 500));
    assert.match((await to.call('list_tasks')).text, new RegExp(text));
  }
  await new Promise(r => setTimeout(r, 6000)); // longer than the reconnect delay
  assert.equal(closed, false);
  ws.close();
});

test('the server never sees the title of a reminder', { skip }, async () => {
  const [line] = createTokens(1);
  const a = await agent('reminder');
  await a.call('redeem', { token: line, server_url: url });
  await a.call('add_task', { text: 'Secret dentist' });
  assert.match((await a.call('set_reminder', { search: 'dentist', at: '2037-01-01T09:00' })).text, /Reminder set/);

  const { deviceToken, encryptionKey } = a.config();
  const { spaceId } = await spaceInfo(deviceToken);
  const row = JSON.parse(execFileSync('node', ['--input-type=module', '-e', `
    import pg from 'pg';
    const c = new pg.Client(process.env.DATABASE_URL);
    await c.connect();
    const { rows } = await c.query('SELECT title, title_encrypted FROM reminders WHERE space_id = $1', ['${spaceId}']);
    console.log(JSON.stringify(rows[0]));
    await c.end();`], { cwd: syncDir, env, encoding: 'utf8' }));
  assert.equal(row.title, null);
  const { setEncryptionKey, decrypt } = await import('../crypto.js');
  await setEncryptionKey(encryptionKey);
  assert.equal(new TextDecoder().decode(await decrypt(row.title_encrypted)), 'Secret dentist');
});
