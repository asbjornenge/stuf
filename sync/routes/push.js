import { Router } from 'express';
import { findDevice, storePushSubscription, storeReminder, deleteReminder, getServerConfig } from '../db.js';

const router = Router();

// The browsers' own push services. The address comes from the client and we are
// the ones who call it, so nothing else will do.
const PUSH_SERVICE = /^(fcm\.googleapis\.com|jmt17\.google\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)+notify\.windows\.com)$/;

function isPushSubscription(subscription) {
  try {
    const { endpoint, keys } = subscription;
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && PUSH_SERVICE.test(url.hostname)
      && endpoint.length < 1000 && typeof keys.p256dh === 'string' && typeof keys.auth === 'string';
  } catch {
    return false;
  }
}

const MAX_TIME = 2 ** 31 - 1; // seconds, what the column holds (year 2038)

async function requireDevice(req, res, next) {
  const tokenHash = req.deviceTokenHash;
  if (!tokenHash) return res.status(401).json({ error: 'Missing authorization' });
  const device = await findDevice(tokenHash);
  if (!device) return res.status(401).json({ error: 'Unknown device' });
  req.device = device;
  next();
}

router.use(requireDevice);

// Return VAPID public key (server-level)
router.get('/vapid-key', async (req, res) => {
  const publicKey = await getServerConfig('vapid_public_key');
  if (!publicKey) return res.status(500).json({ error: 'VAPID keys not configured' });
  res.json({ publicKey });
});

// Store push subscription
router.post('/subscribe', async (req, res) => {
  const { subscription } = req.body;
  if (!isPushSubscription(subscription)) {
    return res.status(400).json({ error: 'Invalid subscription' });
  }
  await storePushSubscription(req.device.space_id, req.device.id, subscription);
  res.json({ ok: true });
});

// Register a reminder (notifies all devices in the space). The title comes
// encrypted; older clients send it in the clear as `title`.
router.post('/reminder', async (req, res) => {
  const { taskId, title, titleEncrypted, notifyAt } = req.body;
  if (!taskId || !notifyAt) {
    return res.status(400).json({ error: 'Missing taskId or notifyAt' });
  }
  if (!Number.isFinite(notifyAt) || notifyAt < 0 || notifyAt / 1000 > MAX_TIME) {
    return res.status(400).json({ error: 'Invalid notifyAt' });
  }
  // Push messages hold 4 kB in all.
  if (titleEncrypted && (typeof titleEncrypted !== 'string' || titleEncrypted.length > 3000)) {
    return res.status(400).json({ error: 'Invalid titleEncrypted' });
  }
  await storeReminder(req.device.space_id, taskId, { title, titleEncrypted, notifyAt });
  res.json({ ok: true });
});

// Cancel a reminder
router.delete('/reminder', async (req, res) => {
  const { taskId } = req.body;
  if (!taskId) return res.status(400).json({ error: 'Missing taskId' });
  await deleteReminder(req.device.space_id, taskId);
  res.json({ ok: true });
});

export default router;
