#!/usr/bin/env node
/**
 * Create prepaid spaces and print one delivery line per token.
 *
 *   DATABASE_URL=postgresql://... node scripts/create-prepaid.js --count 10 --days 365 [--name label] [--yes]
 *
 * Without --yes it only prints what it would do. The tokens go to stdout and
 * everything else to stderr, so `> tokens.txt` gives a clean list. Tokens are
 * stored hashed and cannot be shown again. Unsold tokens do not lose time:
 * the period starts when a token is redeemed.
 */
import { parseArgs } from 'util';
import { createPrepaidSpace, closeDB } from '../db.js';

const GUIDE_URL = 'https://stufapp.net/agents';

const { values } = parseArgs({
  options: {
    count: { type: 'string' },
    days: { type: 'string' },
    name: { type: 'string' },
    yes: { type: 'boolean', default: false },
  },
});
const count = Number(values.count);
const days = Number(values.days);

if (!Number.isInteger(count) || count < 1 || count > 1000 || !Number.isInteger(days) || days < 1 || days > 1825) {
  console.error('usage: create-prepaid.js --count <1-1000> --days <1-1825> [--name label] [--yes]');
  process.exit(1);
}

if (!values.yes) {
  console.error(`Dry run: would create ${count} prepaid space(s) of ${days} days. Re-run with --yes to create them.`);
  process.exit(0);
}

for (let i = 0; i < count; i++) {
  const { token } = await createPrepaidSpace(days, values.name);
  console.log(`${token} · ${GUIDE_URL}`);
}
console.error(`Created ${count} prepaid space(s) of ${days} days.`);
await closeDB();
