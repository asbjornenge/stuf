#!/usr/bin/env node
/**
 * Revoke a prepaid token, for example after a refund.
 *
 *   DATABASE_URL=postgresql://... node scripts/revoke-prepaid.js <token> [--yes]
 *
 * Works for both unused and redeemed tokens: an unused token can no longer be
 * redeemed, and a redeemed space stops syncing. If other tokens have paid for
 * the same space, only this token's days are removed. Encrypted data is kept.
 * Without --yes it only shows which space the token belongs to.
 */
import { getSpaceByPrepaidToken, getDeviceCount, getSpace, revokePrepaidToken, closeDB } from '../db.js';

const args = process.argv.slice(2);
const yes = args.includes('--yes');
// Accepts a whole delivery line; the token is its first word.
const token = args.find(a => !a.startsWith('--'))?.trim().split(/\s+/)[0];

if (!token) {
  console.error('usage: revoke-prepaid.js <token> [--yes]');
  process.exit(1);
}

const date = (seconds) => seconds ? new Date(seconds * 1000).toISOString() : '-';
const key = await getSpaceByPrepaidToken(token);
const space = key?.extended_space_id ? await getSpace(key.extended_space_id) : key;

if (!key) {
  console.error('No prepaid space has this token.');
  process.exitCode = 2;
} else {
  console.log(`space      ${space.id}`);
  console.log(`token      ${key.prepaid_days} days, ${key.extended_space_id ? 'extended the space' : 'opened the space'}`);
  console.log(`redeemed   ${date(key.redeemed_at)}`);
  console.log(`expires    ${date(space.expires_at)}`);
  console.log(`devices    ${await getDeviceCount(space.id)}`);
  console.log(`status     ${space.active ? 'active' : 'blocked'}`);
  if (key.subscription_status === 'revoked') {
    console.log('\nAlready revoked.');
  } else if (space.stripe_subscription_id) {
    console.error('\nRefusing: this space has since moved to a Stripe subscription.');
    process.exitCode = 2;
  } else if (!yes) {
    console.log('\nDry run. Re-run with --yes to revoke.');
  } else {
    const result = await revokePrepaidToken(token);
    console.log(result?.daysRemoved ? `\nRevoked: ${result.daysRemoved} days removed.` : '\nRevoked.');
  }
}
await closeDB();
