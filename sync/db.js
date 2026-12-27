import pg from 'pg';
import { randomBytes, createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import { DATABASE_URL, MODE } from './config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_SPACE_ID = '00000000-0000-0000-0000-000000000000';

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
});
// An idle connection was lost, say because the database restarted. The pool
// makes a new one when needed; without a listener the process would end.
pool.on('error', err => console.warn('Database connection lost:', err.message));

// --- Migrations ---

async function runMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT now()
    )
  `);

  const applied = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
  const appliedSet = new Set(applied.rows.map(r => r.version));

  const migrationsDir = join(__dirname, 'migrations');
  const files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

  for (const file of files) {
    if (appliedSet.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), 'utf-8');
    console.log(`Applying migration: ${file}`);
    await pool.query('BEGIN');
    try {
      await pool.query(sql);
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await pool.query('COMMIT');
    } catch (err) {
      await pool.query('ROLLBACK');
      throw new Error(`Migration ${file} failed: ${err.message}`);
    }
  }
}

export async function initDB() {
  await runMigrations();

  // In standalone mode, ensure the default space exists
  if (getMode() === 'standalone') {
    const { rows } = await pool.query('SELECT id FROM spaces WHERE id = $1', [DEFAULT_SPACE_ID]);
    if (rows.length === 0) {
      await pool.query("INSERT INTO spaces (id, name) VALUES ($1, 'default')", [DEFAULT_SPACE_ID]);
    }
  }
}

// --- Mode helpers ---

export function getMode() {
  return MODE;
}

export function getDefaultSpaceId() {
  return DEFAULT_SPACE_ID;
}

// Ids from the outside are checked first: PostgreSQL treats a malformed uuid as
// an error, while to us it is simply something that does not exist.
const isUuid = (id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

// --- Server config (global, not space-scoped) ---

export async function getServerConfig(key) {
  const { rows } = await pool.query('SELECT value FROM server_config WHERE key = $1', [key]);
  return rows.length > 0 ? rows[0].value : null;
}

export async function setServerConfig(key, value) {
  await pool.query(
    'INSERT INTO server_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
    [key, value]
  );
}

// --- Spaces ---

export async function createSpace(name) {
  const { rows } = await pool.query(
    'INSERT INTO spaces (name) VALUES ($1) RETURNING id',
    [name || null]
  );
  return rows[0].id;
}

export async function getSpace(spaceId) {
  if (!isUuid(spaceId)) return null;
  const { rows } = await pool.query('SELECT * FROM spaces WHERE id = $1', [spaceId]);
  return rows[0] || null;
}

// Whether the space may sync right now: not cancelled or revoked, and not
// past the end of a prepaid period.
export function isSpaceUsable(space) {
  if (!space || !space.active) return false;
  return !space.expires_at || space.expires_at > Math.floor(Date.now() / 1000);
}

// --- Prepaid spaces ---
// A prepaid space is created ahead of time and handed out as a one-time token.
// The token can only pair the first device of its own, empty space.

export async function createPrepaidSpace(days, name) {
  const token = randomBytes(32).toString('hex');
  const { rows } = await pool.query(
    'INSERT INTO spaces (name, prepaid_token_hash, prepaid_days) VALUES ($1, $2, $3) RETURNING id',
    [name || null, hashToken(token), days]
  );
  return { spaceId: rows[0].id, token };
}

export async function getSpaceByPrepaidToken(token) {
  const { rows } = await pool.query(
    'SELECT * FROM spaces WHERE prepaid_token_hash = $1', [hashToken(token)]
  );
  return rows[0] || null;
}

// Redeem a prepaid token: start the period and add the first device.
// Returns the space id, or null if the token is unknown, used or revoked.
// Repeating the call with the same device token succeeds, so a client that
// lost the response can safely retry.
export async function redeemPrepaidToken(token, deviceTokenHash) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE spaces
       SET redeemed_at = extract(epoch FROM now())::integer,
           expires_at = extract(epoch FROM now())::integer + prepaid_days * 86400
       WHERE prepaid_token_hash = $1 AND redeemed_at IS NULL AND active
       RETURNING id`,
      [hashToken(token)]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      const { rows: known } = await client.query(
        `SELECT s.id FROM spaces s JOIN devices d ON d.space_id = s.id
         WHERE s.prepaid_token_hash = $1 AND d.token_hash = $2 AND s.active`,
        [hashToken(token), deviceTokenHash]
      );
      return known[0]?.id || null;
    }
    const spaceId = rows[0].id;
    await client.query('INSERT INTO devices (space_id, token_hash) VALUES ($1, $2)', [spaceId, deviceTokenHash]);
    await client.query(
      `INSERT INTO config (space_id, key, value) VALUES ($1, 'paired', 'true')
       ON CONFLICT (space_id, key) DO UPDATE SET value = 'true'`,
      [spaceId]
    );
    await client.query('COMMIT');
    return spaceId;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Use a prepaid token to add its days to a prepaid space that already exists.
// Time left is kept; a period that has ended restarts now. Repeating the call
// for the same space changes nothing. Returns { expiresAt } or { error }.
export async function extendPrepaidSpace(spaceId, token) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the token first; the target is never an unused token's row.
    const key = (await client.query(
      'SELECT * FROM spaces WHERE prepaid_token_hash = $1 FOR UPDATE', [hashToken(token)]
    )).rows[0];
    const space = (await client.query('SELECT * FROM spaces WHERE id = $1 FOR UPDATE', [spaceId])).rows[0];

    let error = null;
    if (key?.active && key.extended_space_id === spaceId) {
      await client.query('ROLLBACK');
      return { expiresAt: space.expires_at };
    }
    if (!key || !key.active || key.redeemed_at) error = 'invalid_token';
    else if (!space.active) error = 'space_inactive';
    else if (!space.expires_at) error = 'not_prepaid';
    if (error) {
      await client.query('ROLLBACK');
      return { error };
    }

    await client.query(
      'UPDATE spaces SET redeemed_at = extract(epoch FROM now())::integer, extended_space_id = $1 WHERE id = $2',
      [spaceId, key.id]
    );
    const { rows } = await client.query(
      `UPDATE spaces SET expires_at = greatest(expires_at, extract(epoch FROM now())::integer) + $1::integer * 86400
       WHERE id = $2 RETURNING expires_at`,
      [key.prepaid_days, spaceId]
    );
    await client.query('COMMIT');
    return { expiresAt: rows[0].expires_at };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Take back one prepaid token, redeemed or not. If other paid tokens apply to
// the same space, only this token's days are removed; otherwise the space is
// blocked. Data is kept.
export const revokePrepaidToken = (token) => revokeByTokenHash(hashToken(token));

async function revokeByTokenHash(tokenHash) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const key = (await client.query(
      'SELECT * FROM spaces WHERE prepaid_token_hash = $1 FOR UPDATE', [tokenHash]
    )).rows[0];
    if (!key || key.subscription_status === 'revoked') {
      await client.query('ROLLBACK');
      return null;
    }
    const target = key.extended_space_id || key.id;
    const { rows: extensions } = await client.query(
      "SELECT id FROM spaces WHERE extended_space_id = $1 AND id <> $2 AND subscription_status <> 'revoked'",
      [target, key.id]
    );
    const keepSpace = Boolean(key.extended_space_id) || extensions.length > 0;
    await client.query(
      "UPDATE spaces SET subscription_status = 'revoked', active = $1, ended_at = CASE WHEN $1 THEN NULL ELSE now() END WHERE id = $2",
      [!key.extended_space_id && keepSpace, key.id]
    );
    if (keepSpace) {
      await client.query('UPDATE spaces SET expires_at = expires_at - $1::integer * 86400 WHERE id = $2', [key.prepaid_days, target]);
      // Nothing paid for the space any more: its own token was revoked earlier.
      if (key.extended_space_id && extensions.length === 0) {
        await client.query("UPDATE spaces SET active = false, ended_at = now() WHERE id = $1 AND subscription_status = 'revoked'", [target]);
      }
    }
    await client.query('COMMIT');
    return { daysRemoved: keepSpace ? key.prepaid_days : null };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Store the key a checkout paid for, the first time it is asked for. Returns
// its row, or null if it was revoked or belongs to another token.
export async function createPurchasedKey({ token, sessionId, paymentIntent, days }) {
  await pool.query(
    `INSERT INTO spaces (prepaid_token_hash, prepaid_days, checkout_session, payment_intent)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [hashToken(token), days, sessionId, paymentIntent]
  );
  const { rows } = await pool.query(
    "SELECT * FROM spaces WHERE checkout_session = $1 AND prepaid_token_hash = $2 AND subscription_status <> 'revoked'",
    [sessionId, hashToken(token)]
  );
  return rows[0] || null;
}

// The money was paid back.
export async function revokePurchasedKey(paymentIntent) {
  const { rows } = await pool.query('SELECT prepaid_token_hash FROM spaces WHERE payment_intent = $1', [paymentIntent]);
  for (const row of rows) await revokeByTokenHash(row.prepaid_token_hash);
}

// --- Deleting what is left when sync has ended ---

// Spaces whose paid sync ended more than a year ago. Only spaces that were
// paid for: self-hosted ones and those from before payments have no end, and an
// unused token has not begun.
const LONG_ENDED = `
  SELECT id FROM spaces
  WHERE (stripe_subscription_id IS NOT NULL OR redeemed_at IS NOT NULL OR subscription_status = 'revoked')
    AND extended_space_id IS NULL
    AND CASE
      WHEN NOT active THEN ended_at < now() - interval '12 months'
      WHEN expires_at IS NOT NULL THEN to_timestamp(expires_at) < now() - interval '12 months'
      ELSE false
    END`;

export async function deleteLongEndedSpaces() {
  const { rows } = await pool.query(LONG_ENDED);
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Look again under lock: it may have been renewed this very moment.
      const still = await client.query(`${LONG_ENDED} AND id = $1 FOR UPDATE`, [id]);
      if (still.rows.length === 1) {
        for (const table of ['push_subscriptions', 'reminders', 'changes', 'invites', 'config', 'devices']) {
          await client.query(`DELETE FROM ${table} WHERE space_id = $1`, [id]);
        }
        await client.query('UPDATE checkout_claims SET space_id = NULL WHERE space_id = $1', [id]);
        await client.query('UPDATE spaces SET extended_space_id = NULL, active = false WHERE extended_space_id = $1', [id]);
        await client.query('DELETE FROM spaces WHERE id = $1', [id]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  return rows.map(r => r.id);
}

// --- Withdrawals ---

// Register a withdrawal. The first one for an order counts.
export async function addWithdrawal({ orderId, kind, paymentIntents, boughtAt, amount, currency, name, email, statement }) {
  await pool.query(
    `INSERT INTO withdrawals (order_id, kind, payment_intents, bought_at, amount, currency, name, email, statement)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (order_id) DO NOTHING`,
    [orderId, kind, paymentIntents, boughtAt, amount, currency, name, email, statement]
  );
  const { rows } = await pool.query('SELECT * FROM withdrawals WHERE order_id = $1', [orderId]);
  return rows[0];
}

export async function getOpenWithdrawals() {
  const { rows } = await pool.query(
    "SELECT * FROM withdrawals WHERE (confirmed_at IS NULL OR refunded_at IS NULL) AND received_at < now() - interval '20 seconds' ORDER BY id"
  );
  return rows;
}

export async function markWithdrawal(id, column) {
  if (!['confirmed_at', 'refunded_at'].includes(column)) throw new Error(`Unknown column ${column}`);
  await pool.query(`UPDATE withdrawals SET ${column} = now() WHERE id = $1`, [id]);
}

export async function countWithdrawalAttempt(id) {
  const { rows } = await pool.query('UPDATE withdrawals SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts', [id]);
  return rows[0].attempts;
}

// For scripts, so the process can exit.
export async function closeDB() {
  await pool.end();
}

// --- Config (space-scoped) ---

export async function getConfig(spaceId, key) {
  const { rows } = await pool.query(
    'SELECT value FROM config WHERE space_id = $1 AND key = $2',
    [spaceId, key]
  );
  return rows.length > 0 ? rows[0].value : null;
}

export async function setConfig(spaceId, key, value) {
  await pool.query(
    `INSERT INTO config (space_id, key, value) VALUES ($1, $2, $3)
     ON CONFLICT (space_id, key) DO UPDATE SET value = $3`,
    [spaceId, key, value]
  );
}

// --- Pairing ---

export async function initPairing(spaceId) {
  const existing = await getConfig(spaceId, 'pairing_token');
  if (existing) return existing;

  const isPaired = await getConfig(spaceId, 'paired');
  if (isPaired === 'true') return null;

  // Two simultaneous requests must get the same token.
  await pool.query(
    "INSERT INTO config (space_id, key, value) VALUES ($1, 'pairing_token', $2) ON CONFLICT DO NOTHING",
    [spaceId, randomBytes(32).toString('hex')]
  );
  return getConfig(spaceId, 'pairing_token');
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export async function findSpaceByPairingToken(token) {
  const { rows } = await pool.query(
    "SELECT space_id FROM config WHERE key = 'pairing_token' AND value = $1",
    [token]
  );
  return rows.length > 0 ? rows[0].space_id : null;
}

export async function completePairing(spaceId, deviceTokenHash) {
  await pool.query(
    'INSERT INTO devices (space_id, token_hash) VALUES ($1, $2)',
    [spaceId, deviceTokenHash]
  );
  await setConfig(spaceId, 'paired', 'true');
  await pool.query(
    "DELETE FROM config WHERE space_id = $1 AND key = 'pairing_token'",
    [spaceId]
  );
}

// --- Devices ---

export async function findDevice(tokenHash) {
  const { rows } = await pool.query('SELECT * FROM devices WHERE token_hash = $1', [tokenHash]);
  return rows[0] || null;
}

export async function getDeviceCount(spaceId) {
  const { rows } = await pool.query(
    'SELECT COUNT(*) as count FROM devices WHERE space_id = $1',
    [spaceId]
  );
  return parseInt(rows[0].count);
}

export async function getDevicesForSpace(spaceId) {
  const { rows } = await pool.query(
    'SELECT id, name, created_at FROM devices WHERE space_id = $1 ORDER BY created_at ASC',
    [spaceId]
  );
  return rows;
}

export async function updateDeviceName(deviceId, name) {
  await pool.query('UPDATE devices SET name = $1 WHERE id = $2', [name, deviceId]);
}

export async function deleteDevice(deviceId) {
  await pool.query('DELETE FROM push_subscriptions WHERE device_id = $1', [deviceId]);
  await pool.query('DELETE FROM devices WHERE id = $1', [deviceId]);
}

// --- Invites ---

export async function createInvite(spaceId) {
  const token = randomBytes(32).toString('hex');
  const hash = hashToken(token);
  await pool.query('INSERT INTO invites (space_id, token_hash) VALUES ($1, $2)', [spaceId, hash]);
  return token;
}

export async function verifyAndConsumeInvite(token) {
  const hash = hashToken(token);
  const { rows } = await pool.query('SELECT * FROM invites WHERE token_hash = $1', [hash]);
  if (rows.length === 0) return null;
  const invite = rows[0];
  await pool.query('DELETE FROM invites WHERE token_hash = $1', [hash]);
  return invite.space_id;
}

export async function addDevice(spaceId, tokenHash) {
  await pool.query(
    'INSERT INTO devices (space_id, token_hash) VALUES ($1, $2)',
    [spaceId, tokenHash]
  );
}

// --- Snapshot ---

// `seq` is the change cursor the pushing device had fully pulled and applied
// when it produced the snapshot. Everything with seq <= snapshot_seq is
// therefore contained in the snapshot, which is what makes compaction safe.
// Legacy clients omit it; we then fall back to the current last seq and mark
// the snapshot as not compaction-safe.
export async function storeSnapshot(spaceId, data, deviceId, seq) {
  const lastSeq = await getLastSeq(spaceId);
  const exact = Number.isInteger(seq) && seq >= 0 && seq <= lastSeq;
  await setConfig(spaceId, 'snapshot', data);
  await setConfig(spaceId, 'snapshot_seq', String(exact ? seq : lastSeq));
  await setConfig(spaceId, 'snapshot_exact', exact ? '1' : '0');
  await setConfig(spaceId, 'snapshot_device', String(deviceId));
  await setConfig(spaceId, 'snapshot_at', String(Math.floor(Date.now() / 1000)));
}

export async function getSnapshot(spaceId) {
  const data = await getConfig(spaceId, 'snapshot');
  const seqStr = await getConfig(spaceId, 'snapshot_seq');
  const seq = parseInt(seqStr) || 0;
  return data ? { data, seq } : null;
}

// Seq up to which old changes have been deleted (0 = never compacted).
export async function getCompactedSeq(spaceId) {
  return parseInt(await getConfig(spaceId, 'compacted_seq')) || 0;
}

// Delete changes already contained in the space's snapshot and older than
// `graceSeconds`. Only runs against snapshots that carry an exact seq.
// Returns { deleted, compactedSeq } or null if nothing could be done.
export async function compactChanges(spaceId, graceSeconds) {
  const exact = await getConfig(spaceId, 'snapshot_exact');
  const snapshotSeq = parseInt(await getConfig(spaceId, 'snapshot_seq')) || 0;
  if (exact !== '1' || snapshotSeq === 0) return null;
  const cutoff = Math.floor(Date.now() / 1000) - graceSeconds;
  const { rows } = await pool.query(
    'DELETE FROM changes WHERE space_id = $1 AND seq <= $2 AND created_at <= $3 RETURNING seq',
    [spaceId, snapshotSeq, cutoff]
  );
  if (rows.length === 0) return { deleted: 0, compactedSeq: await getCompactedSeq(spaceId) };
  const maxDeleted = Math.max(...rows.map(r => r.seq));
  const compactedSeq = Math.max(maxDeleted, await getCompactedSeq(spaceId));
  await setConfig(spaceId, 'compacted_seq', String(compactedSeq));
  return { deleted: rows.length, compactedSeq };
}

// --- Epochs ---
// The document's Automerge history can only grow. Rotating the epoch
// replaces it with a fresh document (same state, no history): the client
// pushes the new snapshot, the old change log is dropped, and every push
// must carry the current epoch so old-history changes cannot mix in.

export async function getEpoch(spaceId) {
  return parseInt(await getConfig(spaceId, 'epoch')) || 0;
}

export async function rotateEpoch(spaceId, snapshot, deviceId, newEpoch) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      "SELECT value FROM config WHERE space_id = $1 AND key = 'epoch' FOR UPDATE", [spaceId]
    );
    const current = rows.length ? parseInt(rows[0].value) || 0 : 0;
    if (newEpoch !== current + 1) {
      await client.query('ROLLBACK');
      return { ok: false, epoch: current };
    }
    const seqRes = await client.query('SELECT MAX(seq) AS s FROM changes WHERE space_id = $1', [spaceId]);
    const lastSeq = seqRes.rows[0].s || 0;
    const prev = await client.query(
      "SELECT value FROM config WHERE space_id = $1 AND key = 'snapshot'", [spaceId]
    );
    const set = async (key, value) => client.query(
      'INSERT INTO config (space_id, key, value) VALUES ($1, $2, $3) ON CONFLICT (space_id, key) DO UPDATE SET value = EXCLUDED.value',
      [spaceId, key, value]
    );
    if (prev.rows.length) await set('snapshot_prev', prev.rows[0].value);
    await set('snapshot', snapshot);
    await set('snapshot_seq', String(lastSeq));
    await set('snapshot_exact', '1');
    await set('snapshot_device', String(deviceId));
    await set('snapshot_at', String(Math.floor(Date.now() / 1000)));
    await set('epoch', String(newEpoch));
    await set('compacted_seq', String(lastSeq));
    const del = await client.query('DELETE FROM changes WHERE space_id = $1', [spaceId]);
    await client.query('COMMIT');
    return { ok: true, epoch: newEpoch, seq: lastSeq, deleted: del.rowCount };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getSpacesWithSnapshot() {
  const { rows } = await pool.query(
    "SELECT DISTINCT space_id FROM config WHERE key = 'snapshot'"
  );
  return rows.map(r => r.space_id);
}

// --- Changes ---

// `changes` is an array of either strings (legacy: ciphertext only) or
// { data, hash } objects. Rows with a hash are de-duplicated per space; a
// duplicate is silently skipped. Single statement, so the batch is atomic and
// insertion (seq) order follows array order.
export async function storeChanges(spaceId, changes, deviceId) {
  const datas = [];
  const hashes = [];
  for (const c of changes) {
    if (typeof c === 'string') {
      datas.push(c);
      hashes.push(null);
    } else {
      datas.push(c.data);
      hashes.push(typeof c.hash === 'string' && c.hash.length > 0 ? c.hash : null);
    }
  }
  const { rowCount } = await pool.query(
    `INSERT INTO changes (space_id, data, device_id, hash)
     SELECT $1, t.d, $2, t.h
     FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t(d, h, ord)
     ORDER BY t.ord
     ON CONFLICT (space_id, hash) WHERE hash IS NOT NULL DO NOTHING`,
    [spaceId, deviceId, datas, hashes]
  );
  return { stored: rowCount, duplicates: changes.length - rowCount };
}

// Without `limit` returns everything after `since` (legacy clients).
export async function getChangesSince(spaceId, since, limit) {
  if (limit) {
    const { rows } = await pool.query(
      'SELECT seq, data FROM changes WHERE space_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3',
      [spaceId, since, limit]
    );
    return rows;
  }
  const { rows } = await pool.query(
    'SELECT seq, data FROM changes WHERE space_id = $1 AND seq > $2 ORDER BY seq ASC',
    [spaceId, since]
  );
  return rows;
}

export async function getLastSeq(spaceId) {
  const { rows } = await pool.query(
    'SELECT MAX(seq) as lastseq FROM changes WHERE space_id = $1',
    [spaceId]
  );
  return rows[0].lastseq || 0;
}

// --- Push Subscriptions ---

export async function storePushSubscription(spaceId, deviceId, subscription) {
  await pool.query(
    `INSERT INTO push_subscriptions (space_id, device_id, endpoint, keys_p256dh, keys_auth)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET device_id = $2, keys_p256dh = $4, keys_auth = $5`,
    [spaceId, deviceId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
  );
}

export async function deletePushSubscription(endpoint) {
  await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
}

export async function getPushSubscriptionsForSpace(spaceId) {
  const { rows } = await pool.query(
    'SELECT * FROM push_subscriptions WHERE space_id = $1',
    [spaceId]
  );
  return rows;
}

// --- Reminders ---

export async function storeReminder(spaceId, taskId, { title, titleEncrypted, notifyAt }) {
  await pool.query(
    `INSERT INTO reminders (space_id, task_id, title, title_encrypted, notify_at, sent)
     VALUES ($1, $2, $3, $4, $5, 0)
     ON CONFLICT (space_id, task_id) DO UPDATE SET title = $3, title_encrypted = $4, notify_at = $5, sent = 0`,
    [spaceId, taskId, titleEncrypted ? null : title || null, titleEncrypted || null, Math.floor(notifyAt / 1000)]
  );
}

export async function deleteReminder(spaceId, taskId) {
  await pool.query(
    'DELETE FROM reminders WHERE space_id = $1 AND task_id = $2',
    [spaceId, taskId]
  );
}

export async function getDueReminders() {
  const now = Math.floor(Date.now() / 1000);
  const { rows } = await pool.query(
    'SELECT * FROM reminders WHERE notify_at <= $1 AND sent = 0',
    [now]
  );
  return rows;
}

export async function markReminderSent(id) {
  // The title has done its job; no reason to keep it.
  await pool.query('UPDATE reminders SET sent = 1, title = NULL, title_encrypted = NULL WHERE id = $1', [id]);
}

// Create the space a checkout paid for. Safe to repeat: the same checkout
// always leads to the same space.
export async function createPaidSpace(name, customerId, subscriptionId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'INSERT INTO spaces (name, stripe_customer_id, stripe_subscription_id) VALUES ($1, $2, $3) RETURNING id',
      [name || null, customerId, subscriptionId]
    );
    const claim = await client.query(
      'INSERT INTO checkout_claims (subscription_id, space_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [subscriptionId, rows[0].id]
    );
    if (claim.rowCount === 1) {
      await client.query('COMMIT');
      return rows[0].id;
    }
    await client.query('ROLLBACK');
    return await getClaimedSpace(client, subscriptionId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getClaimedSpace(client, subscriptionId) {
  const { rows } = await client.query(
    'SELECT space_id FROM checkout_claims WHERE subscription_id = $1', [subscriptionId]
  );
  return rows[0].space_id;
}

// Move a space to the subscription a checkout created. Returns false if that
// checkout already paid for another space. Repeating it for the same space
// changes nothing, so an old checkout cannot reactivate a lapsed one.
export async function renewSpace(spaceId, customerId, subscriptionId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      'INSERT INTO checkout_claims (subscription_id, space_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [subscriptionId, spaceId]
    );
    if (claim.rowCount === 0) {
      await client.query('ROLLBACK');
      return await getClaimedSpace(client, subscriptionId) === spaceId;
    }
    // The subscription takes over from any prepaid period.
    await client.query(
      `UPDATE spaces SET stripe_customer_id = $1, stripe_subscription_id = $2,
         subscription_status = 'active', active = true, expires_at = NULL, ended_at = NULL
       WHERE id = $3`,
      [customerId, subscriptionId, spaceId]
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getSpaceBySubscription(subscriptionId) {
  const { rows } = await pool.query(
    'SELECT * FROM spaces WHERE stripe_subscription_id = $1',
    [subscriptionId]
  );
  return rows[0] || null;
}

export async function setSubscriptionStatus(spaceId, status) {
  // A failed card is tried again for a while before Stripe gives up and ends
  // the subscription. Keep syncing until then.
  const active = status === 'active' || status === 'past_due';
  await pool.query(
    `UPDATE spaces SET subscription_status = $1, active = $2,
       ended_at = CASE WHEN $2 THEN NULL ELSE COALESCE(ended_at, now()) END
     WHERE id = $3`,
    [status, active, spaceId]
  );
}

export async function upsertSharedNote(id, content) {
  if (id && isUuid(id)) {
    const { rows } = await pool.query(
      'UPDATE shared_notes SET content = $1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [content, id]
    );
    if (rows[0]) return rows[0].id;
  }
  const { rows } = await pool.query(
    'INSERT INTO shared_notes (content) VALUES ($1) RETURNING id',
    [content]
  );
  return rows[0].id;
}

export async function getSharedNote(id) {
  if (!isUuid(id)) return null;
  const { rows } = await pool.query('SELECT * FROM shared_notes WHERE id = $1', [id]);
  return rows[0] || null;
}

export default pool;
