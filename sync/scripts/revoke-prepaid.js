#!/usr/bin/env node
/**
 * Revoke a prepaid token, for example after a refund.
 *
 *   DATABASE_URL=postgresql://... node scripts/revoke-prepaid.js <token> [--yes]
 *
 * Works for both unused and redeemed tokens: an unused token can no longer be
 * redeemed, and a redeemed space stops syncing. The encrypted data is kept.
 * Without --yes it only shows which space the token belongs to.
 */
import { getSpaceByPrepaidToken, getDeviceCount, revokePrepaidSpace, closeDB } from '../db.js';

const args = process.argv.slice(2);
const yes = args.includes('--yes');
// Accepts a whole delivery line; the token is its first word.
const token = args.find(a => !a.startsWith('--'))?.trim().split(/\s+/)[0];

if (!token) {
  console.error('usage: revoke-prepaid.js <token> [--yes]');
  process.exit(1);
}

const date = (seconds) => seconds ? new Date(seconds * 1000).toISOString() : '-';
const space = await getSpaceByPrepaidToken(token);

if (!space) {
  console.error('No prepaid space has this token.');
  process.exitCode = 2;
} else {
  console.log(`space      ${space.id}`);
  console.log(`redeemed   ${date(space.redeemed_at)}`);
  console.log(`expires    ${date(space.expires_at)}`);
  console.log(`devices    ${await getDeviceCount(space.id)}`);
  console.log(`status     ${space.active ? 'active' : 'blocked'}`);
  if (space.stripe_subscription_id) {
    console.error('\nRefusing: this space has since moved to a Stripe subscription.');
    process.exitCode = 2;
  } else if (!yes) {
    console.log('\nDry run. Re-run with --yes to revoke.');
  } else {
    await revokePrepaidSpace(space.id);
    console.log('\nRevoked.');
  }
}
await closeDB();
