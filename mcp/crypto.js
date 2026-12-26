import { webcrypto } from 'crypto';

const crypto = webcrypto;

let encryptionKey = null;

export function generateDeviceToken() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
}

// AES-256 key, base64-encoded like the keys the app exports.
export function generateEncryptionKey() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
}

export async function setEncryptionKey(base64Key) {
  const raw = Buffer.from(base64Key, 'base64');
  encryptionKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encrypt(data) {
  if (!encryptionKey) throw new Error('Encryption key not set');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // data is Uint8Array or Array — encrypt raw bytes
  const input = data instanceof Uint8Array ? data : new Uint8Array(data);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, encryptionKey, input);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return Buffer.from(combined).toString('base64');
}

export async function decrypt(base64Data) {
  if (!encryptionKey) throw new Error('Encryption key not set');
  const combined = Buffer.from(base64Data, 'base64');
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, encryptionKey, ciphertext);
  return new Uint8Array(decrypted);
}

// A task title for a push message, decrypted by the app on each device.
// Shortened, since push messages hold 4 kB.
export async function encryptTitle(title) {
  return encrypt(new TextEncoder().encode([...title].slice(0, 200).join('')));
}
