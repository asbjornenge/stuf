import { Router } from 'express';
import {
  findSpaceByPairingToken, completePairing, hashToken, redeemPrepaidToken, extendPrepaidSpace, getSpace, isSpaceUsable,
  findDevice, createInvite, verifyAndConsumeInvite, addDevice,
} from '../db.js';

const router = Router();

// First device pairing, using the server's pairing token or a prepaid token
router.post('/pair', async (req, res) => {
  const { pairingToken, deviceToken } = req.body;

  if (!pairingToken || !deviceToken) {
    return res.status(400).json({ error: 'Missing pairingToken or deviceToken' });
  }

  const tokenHash = hashToken(deviceToken);
  if (await redeemPrepaidToken(pairingToken, tokenHash)) {
    return res.json({ status: 'paired' });
  }

  const spaceId = await findSpaceByPairingToken(pairingToken);
  if (!spaceId) {
    return res.status(403).json({ error: 'Invalid or expired pairing token' });
  }

  await completePairing(spaceId, tokenHash);

  res.json({ status: 'paired' });
});

const EXTEND_ERRORS = {
  invalid_token: 'Invalid, used or revoked token',
  space_inactive: 'Access to this space was revoked',
  not_prepaid: 'This space is not prepaid, so there is no period to extend',
};

// Extend the device's prepaid space with another prepaid token. Works after
// the period has ended too.
router.post('/extend', async (req, res) => {
  const device = req.deviceTokenHash && await findDevice(req.deviceTokenHash);
  if (!device) return res.status(401).json({ error: 'Unauthorized' });
  const { token } = req.body;
  if (!token || typeof token !== 'string') return res.status(400).json({ error: 'Missing token' });

  const { error, expiresAt } = await extendPrepaidSpace(device.space_id, token);
  if (error) return res.status(403).json({ error: EXTEND_ERRORS[error] });
  res.json({ expiresAt: expiresAt * 1000 });
});

// Create invite for additional device (requires authenticated device)
router.post('/invite', async (req, res) => {
  const tokenHash = req.deviceTokenHash;
  if (!tokenHash) return res.status(401).json({ error: 'Unauthorized' });

  const device = await findDevice(tokenHash);
  if (!device) return res.status(401).json({ error: 'Unauthorized' });

  if (!isSpaceUsable(await getSpace(device.space_id))) {
    return res.status(403).json({ error: 'space_inactive' });
  }

  const inviteToken = await createInvite(device.space_id);
  res.json({ inviteToken });
});

// Additional device pairing (using invite token)
router.post('/pair/invite', async (req, res) => {
  const { inviteToken, deviceToken } = req.body;

  if (!inviteToken || !deviceToken) {
    return res.status(400).json({ error: 'Missing inviteToken or deviceToken' });
  }

  const spaceId = await verifyAndConsumeInvite(inviteToken);
  if (!spaceId) {
    return res.status(403).json({ error: 'Invalid or expired invite token' });
  }

  const tokenHash = hashToken(deviceToken);
  await addDevice(spaceId, tokenHash);

  res.json({ status: 'paired' });
});

export default router;
