import * as Automerge from '@automerge/automerge';
import WebSocket from 'ws';
import { encrypt, decrypt } from './crypto.js';

let doc = Automerge.init();
let lastSeq = 0;
let epoch = 0;   // document generation on the server; pushes must match
let serverUrl = null;
let deviceToken = null;
let deviceId = null;
let ws = null;
let reconnectTimer = null;
let disconnected = false;
let unpushedFrom = null; // heads before the first change the server may lack
let pushQueue = Promise.resolve();
let onChangeCallback = null;

export function configure(url, token) {
  serverUrl = url.replace(/\/$/, '');
  deviceToken = token;
}

export function getServerUrl() { return serverUrl; }
export function getDeviceToken() { return deviceToken; }

export function getDoc() {
  return doc;
}

function headers() {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${deviceToken}`
  };
}

const PULL_PAGE = 500;

// Pull everything after our cursor, one page at a time. If the server has
// compacted history past our cursor (410), start over from the snapshot.
export async function pullChanges() {
  for (;;) {
    const res = await fetch(`${serverUrl}/api/changes?since=${lastSeq}&limit=${PULL_PAGE}`, { headers: headers() });
    if (res.status === 410) {
      lastSeq = 0;
      return initialize();
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error === 'space_inactive'
        ? 'The sync period has expired or access was revoked.'
        : `Pull failed: ${body.error || `HTTP ${res.status}`}`);
    }
    const { changes, lastSeq: cursor, hasMore, epoch: serverEpoch } = await res.json();
    if (Number.isInteger(serverEpoch) && serverEpoch !== epoch) {
      // The document was replaced (history compacted): reload from snapshot.
      lastSeq = 0;
      return initialize();
    }
    for (const { data } of changes) {
      try {
        const change = await decrypt(data);
        [doc] = Automerge.applyChanges(doc, [change]);
      } catch (err) {
        console.warn(`Failed to apply change: ${err.message}`);
      }
    }
    if (cursor !== undefined) lastSeq = cursor;
    if (!hasMore) return doc;
  }
}

export async function pullSnapshot() {
  const res = await fetch(`${serverUrl}/api/changes/snapshot`, { headers: headers() });
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Snapshot pull failed: ${res.status}`);
  }
  const { data, seq, epoch: serverEpoch } = await res.json();
  const sameDocument = !Number.isInteger(serverEpoch) || serverEpoch === epoch;
  if (data) {
    const loaded = Automerge.load(await decrypt(data));
    if (sameDocument) {
      doc = Automerge.merge(loaded, doc); // keeps changes not pushed yet
    } else {
      doc = loaded;
      unpushedFrom = null;
    }
    epoch = Number.isInteger(serverEpoch) ? serverEpoch : epoch;
    lastSeq = seq || 0;
  }
  return doc;
}

// Push everything the server may lack. `unpushedFrom` is only cleared once the
// server has stored the changes, so a failed push is retried by the next one.
// Without that, later changes would depend on one the server never received.
async function pushPending() {
  if (!unpushedFrom) return;
  const heads = Automerge.getHeads(doc);
  const changes = Automerge.getChanges(Automerge.view(doc, unpushedFrom), doc);
  if (changes.length > 0) {
    // Each change carries its Automerge hash (plaintext) so the server can
    // de-duplicate; re-sending a change is always safe.
    const entries = await Promise.all(changes.map(async c => ({
      data: await encrypt(c),
      hash: Automerge.decodeChange(c).hash,
    })));
    const res = await fetch(`${serverUrl}/api/changes`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ changes: entries, formatVersion: 3, epoch })
    });
    if (res.status === 409) {
      const body = await res.json().catch(() => ({}));
      if (body.error !== 'epoch_mismatch') throw new Error(`Push failed: ${body.error || 409}`);
      // Another device compacted history. Reload the new document; the
      // caller's change was made against the old one and must be redone.
      lastSeq = 0;
      unpushedFrom = null;
      await initialize();
      throw new EpochChangedError();
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error === 'space_inactive'
        ? 'the sync period has expired or access was revoked'
        : body.error || `HTTP ${res.status}`);
    }
    // The cursor is left alone: another device may have pushed in between,
    // and pulling our own changes again is harmless.
  }
  // Changes made while the request was in flight are still unpushed.
  const now = Automerge.getHeads(doc);
  const same = now.length === heads.length && now.every(h => heads.includes(h));
  unpushedFrom = same ? null : heads;
}

class EpochChangedError extends Error {
  constructor() {
    super('The shared document was compacted by another device. Please retry the operation.');
  }
}

// One push at a time, in order.
function push() {
  const run = pushQueue.then(pushPending);
  pushQueue = run.catch(() => {});
  return run;
}

// Learn which device we are, so changes can say who made them, and give the
// device a name if it has none. Not essential, so failures are only logged.
export async function identify(name) {
  try {
    const res = await fetch(`${serverUrl}/api/space-info`, { headers: headers() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { currentDeviceId, devices } = await res.json();
    deviceId = currentDeviceId;
    if (!name || devices.find(d => d.id === deviceId)?.name) return;
    await fetch(`${serverUrl}/api/device/name`, { method: 'PUT', headers: headers(), body: JSON.stringify({ name }) });
  } catch (err) {
    console.warn('Could not identify device:', err.message);
  }
}

export function getDeviceId() { return deviceId; }

// `op` names the operation. It is stored, encrypted, in the change itself
// together with the device id, in the same form as the app does.
export async function applyAndPush(op, changeFn) {
  const before = Automerge.getHeads(doc);
  const message = JSON.stringify({ op, ...(deviceId != null && { device: deviceId }) });
  doc = Automerge.change(doc, { message }, changeFn);
  if (!unpushedFrom) unpushedFrom = before;
  try {
    await push();
  } catch (err) {
    if (err instanceof EpochChangedError) throw err;
    throw new Error(`The change is kept in memory but has not reached the server: ${err.message}. Do not repeat it; it is sent with the next change or when the connection returns.`);
  }
  return doc;
}

// Stop listening for changes, for good. The socket and its reconnect timer are
// what keep the process alive; requests in progress still finish.
export function disconnect() {
  disconnected = true;
  clearTimeout(reconnectTimer);
  ws?.terminate();
}

export function connectWebSocket(onChange) {
  if (disconnected) return;
  onChangeCallback = onChange;
  const wsUrl = serverUrl.replace(/^http/, 'ws') + `/api/ws?token=${deviceToken}`;
  ws = new WebSocket(wsUrl);
  ws.on('message', async (data) => {
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'new_changes') {
        await pullChanges();
        if (onChangeCallback) onChangeCallback(doc);
      }
    } catch (err) {
      console.warn('WS message error:', err.message);
    }
  });
  ws.on('open', async () => {
    try {
      await push();
      await pullChanges();
    } catch (err) {
      console.warn('Sync on connect failed:', err.message);
    }
  });
  ws.on('close', () => {
    if (!disconnected) reconnectTimer = setTimeout(() => connectWebSocket(onChange), 5000);
  });
  ws.on('error', (err) => {
    console.warn('WS error:', err.message);
  });
}

export async function initialize() {
  try {
    await pullSnapshot();
  } catch (e) {
    // No snapshot available
  }
  await pullChanges();
  return doc;
}
