# stꝋf

Open-source, offline-first to-do app with encrypted sync.

🔗 [stufapp.net](https://stufapp.net)

## Monorepo structure

| Package | Description |
|---|---|
| [`app/`](./app) | React + Vite frontend |
| [`sync/`](./sync) | Node.js sync backend |
| [`landing/`](./landing) | Marketing/landing page |
| [`mcp/`](./mcp) | MCP server for AI integration |

---

## Get it

| | |
|---|---|
| **App** | Free, on one device: [app.stufapp.net](https://app.stufapp.net) |
| **Sync & Backup** | $20 per year, taxes included. All your devices and your AI agent, end-to-end encrypted, on our server: [get it in the app](https://app.stufapp.net/?sync) |
| **For an agent only** | $20 for one year, paid once: [buy a key](https://stufapp.net/agents/buy/) |
| **Self-host** | Free. Run the sync server yourself, see below |

### Self-host

```bash
git clone https://github.com/asbjornenge/stuf
cd stuf
docker compose -f docker-compose.selfhost.yml up -d
```

Then enter the server's address in the app under Settings → Sync → Self-host Sync Server. Other devices need an `https` address, so put it behind a reverse proxy with a certificate.

---

## Development

All services are configured via a single `.env` file at the root:

```bash
cp .env.example .env
# edit .env with your values
docker compose up
```

| Service | URL |
|---|---|
| app | http://localhost:5173 |
| sync | http://localhost:3000 |
| landing | http://localhost:5174 |

---

## app

React + Vite frontend.

| Script | Description |
|---|---|
| `npm run dev` | Start dev server |
| `npm run build` | Production build |
| `npm run preview` | Preview production build |

---

## sync

Node.js/Express backend with PostgreSQL.

| Script | Description |
|---|---|
| `npm start` | Start server |
| `npm test` | Run tests (needs `TEST_DATABASE_URL`, a disposable database) |

**Modes** (set via `MODE` in `.env`):

| Mode | Description |
|---|---|
| `standalone` | Single space, single user — default for self-hosting |
| `multi` | Multiple spaces — set `PAYMENTS_ENABLED=true` to require Stripe payment per space |

**Change log housekeeping**

Clients push encrypted Automerge changes together with the change hash, and the server ignores duplicates. Pulls are paged (`?since=&limit=`), and a device that does not know the server state bootstraps from the space snapshot instead of the full log.

| Env | Default | Description |
|---|---|---|
| `COMPACT_AFTER_DAYS` | `0` (off) | Daily job deleting changes already contained in a space's snapshot once they are older than this many days |
| `PULL_PAGE_MAX` | `2000` | Upper bound for `limit` on paged pulls |

Manual one-off compaction of a single space (dry run without `--yes`):

```bash
DATABASE_URL=postgresql://... node scripts/compact-space.js <spaceId> [--grace-days N] [--yes]
```

It refuses unless the latest snapshot was pushed by an up-to-date client (which reports the exact change cursor the snapshot contains). Clients whose cursor predates compacted history get `410 history_compacted` and re-bootstrap from the snapshot, so update all devices before compacting.

**Prepaid spaces**

A prepaid space is sold as a one-time token instead of a Stripe subscription. The period starts when the token is redeemed, and the server refuses to sync once it ends. Only the token's hash is stored, so save the output:

```bash
DATABASE_URL=postgresql://... node scripts/create-prepaid.js --count 10 --days 365 --yes > tokens.txt
```

A token opens a new space, or extends the prepaid space the agent already has.

To take back a token after a refund, whether or not it has been redeemed (dry run without `--yes`). If other tokens have paid for the same space, only this token's days are removed:

```bash
DATABASE_URL=postgresql://... node scripts/revoke-prepaid.js <token> [--yes]
```

Both need the database migrations, which run when the server starts.

**Payments**

| Env | Description |
|---|---|
| `STRIPE_PRICE_ID` | Yearly subscription, bought in the app |
| `STRIPE_KEY_PRICE_ID`, `KEY_SECRET` | One-time price for a prepaid key, bought at `/agents/buy/`, and the secret keys are made from. Never change the secret: keys already sold could not be shown again |
| `STRIPE_MANAGED_PAYMENTS` | `true` lets Stripe handle payment, receipt and tax. You are still the seller. Prices must include tax, and only the countries in `countries.js` can buy |
| `STRIPE_WEBHOOK_SECRET` | For `/api/stripe/webhook`. Events: `invoice.paid`, `invoice.payment_failed`, `customer.subscription.deleted`, `charge.refunded` |
| `SMTP_URL`, `MAIL_FROM` | Mail server and sender for confirming withdrawals. Required by law when selling to consumers in the EU. Withdrawals are kept in the table `withdrawals` |
| `SITE_URL` | Where the buyer returns to, default `https://stufapp.net` |

---

## landing

Static marketing site built with Vite. `/agents` is the guide for agents with a prepaid token.

| Script | Description |
|---|---|
| `npm run dev` | Start dev server |
| `npm run build` | Production build |

---

## AI / MCP

stuf is AI-ready via [MCP](https://modelcontextprotocol.io). Let your AI assistant manage tasks, set reminders, and organize projects — synced to all your devices.

### Quick setup

```bash
claude mcp add stuf -- npx -y stuf-mcp@latest
```

Then call the `pair` tool to connect via QR code from the stuf app, or `redeem` if you have a prepaid token.

### What it can do

- Add, update, complete, and delete tasks
- Manage checklists, notes, tags, and projects
- Snooze tasks and set push notification reminders
- Reorder and organize your task list

See [`mcp/README.md`](./mcp/README.md) for full documentation.
