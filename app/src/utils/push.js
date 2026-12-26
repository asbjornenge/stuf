import { getSyncConfig } from './sync.js';
import { encryptTitle } from './crypto.js';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
}

async function apiFetch(path, options = {}) {
  const config = getSyncConfig();
  if (!config) return null;

  const res = await fetch(`${config.serverUrl}/api/push${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.deviceToken}`,
      ...options.headers,
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }

  return res.json();
}

export async function subscribeToPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    console.warn('Push not supported');
    return null;
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    console.warn('Notification permission denied');
    return null;
  }

  const registration = await navigator.serviceWorker.ready;

  // Get VAPID public key from server
  const { publicKey } = await apiFetch('/vapid-key');

  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  });

  // Send subscription to server
  await apiFetch('/subscribe', {
    method: 'POST',
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });

  return subscription;
}

export async function registerReminder(taskId, taskName, notifyAt) {
  return apiFetch('/reminder', {
    method: 'POST',
    body: JSON.stringify({ taskId: String(taskId), titleEncrypted: await encryptTitle(taskName), notifyAt }),
  });
}

const ENCRYPTED_KEY = 'stuf-reminders-encrypted';

// Reminders set before titles were encrypted are on the server in the clear.
// Register the coming ones again, once, which replaces them.
export async function encryptOldReminders(tasks) {
  if (localStorage.getItem(ENCRYPTED_KEY)) return;
  for (const task of tasks) {
    if (task.reminder > Date.now()) await registerReminder(task.id, task.name || '', task.reminder);
  }
  localStorage.setItem(ENCRYPTED_KEY, '1');
}

export async function cancelReminder(taskId) {
  return apiFetch('/reminder', {
    method: 'DELETE',
    body: JSON.stringify({ taskId: String(taskId) }),
  });
}
