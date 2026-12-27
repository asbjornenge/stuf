import { config } from 'tiny-env-config';

export const PORT = config('PORT', '3000');
export const BASE_PATH = config('BASE_PATH', '').replace(/\/+$/, '');
export const MODE = config('MODE', 'standalone');
export const DATABASE_URL = config('DATABASE_URL', 'postgresql://stuf:stuf@localhost:5432/stuf');
export const SENTRY_DSN = config('SENTRY_DSN', '');
export const VAPID_CONTACT = config('VAPID_CONTACT', 'mailto:stuf@localhost');
export const PAYMENTS_ENABLED = config('PAYMENTS_ENABLED', 'false') === 'true';
export const STRIPE_SECRET_KEY = config('STRIPE_SECRET_KEY', '');
export const STRIPE_PRICE_ID = config('STRIPE_PRICE_ID', '');
export const STRIPE_WEBHOOK_SECRET = config('STRIPE_WEBHOOK_SECRET', '');
// Let Stripe handle payment, receipt and tax (Managed Payments). We are still
// the seller; Link, a Stripe company, only counts as one for the tax. The prices must
// include tax, and the products need an eligible tax code.
export const STRIPE_MANAGED_PAYMENTS = config('STRIPE_MANAGED_PAYMENTS', 'false') === 'true';
// One-time price for a prepaid key. Keys are for sale when both of these are
// set. Keep KEY_SECRET: with another one, keys already sold cannot be shown.
export const STRIPE_KEY_PRICE_ID = config('STRIPE_KEY_PRICE_ID', '');
export const KEY_SECRET = config('KEY_SECRET', '');
export const SITE_URL = config('SITE_URL', 'https://stufapp.net').replace(/\/+$/, '');
// For confirming withdrawals. Selling to consumers requires it.
export const SMTP_URL = config('SMTP_URL', '');
export const MAIL_FROM = config('MAIL_FROM', 'stuf <support@stufapp.net>');
export const BODY_LIMIT = config('BODY_LIMIT', '50mb');
// Change-log compaction: delete changes already contained in a space's
// snapshot once they are older than this many days. 0 disables compaction.
export const COMPACT_AFTER_DAYS = parseInt(config('COMPACT_AFTER_DAYS', '0')) || 0;
// Max changes returned per paged pull.
export const PULL_PAGE_MAX = parseInt(config('PULL_PAGE_MAX', '2000')) || 2000;
