import { generateDeviceToken, generateEncryptionKey } from './crypto.js';
import { saveConfig, loadPending, savePending, clearPending } from './config.js';

export const HOSTED_SERVER_URL = 'https://sync.stufapp.net';

// Redeem a prepaid token as the first device of a new space. The device token
// and encryption key are generated here; the server never sees the key.
//
// The credentials are saved before the request. If the response is lost, a
// retry with the same token reuses them, and the server accepts the repeat.
export async function redeemToken(input, serverUrl = HOSTED_SERVER_URL) {
  // Accepts a whole delivery line; the token is its first word.
  const token = input.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('This does not look like a stuf token (64 hex characters).');
  const url = serverUrl.replace(/\/+$/, '');

  let pending = loadPending();
  if (pending?.token !== token || pending.serverUrl !== url) {
    pending = {
      token,
      serverUrl: url,
      deviceToken: generateDeviceToken(),
      encryptionKey: generateEncryptionKey(),
    };
    savePending(pending);
  }

  let res;
  try {
    res = await fetch(`${url}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingToken: token, deviceToken: pending.deviceToken }),
    });
  } catch (err) {
    throw new Error(`Could not reach ${url} (${err.message}). Call redeem again with the same token to retry.`);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // Only a clear rejection means the credentials are useless.
    if (res.status === 403) clearPending();
    throw new Error(body.error || `HTTP ${res.status}`);
  }

  const config = { serverUrl: url, deviceToken: pending.deviceToken, encryptionKey: pending.encryptionKey };
  saveConfig(config);
  clearPending();
  return config;
}
