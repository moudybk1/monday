# Monday

Monday (Flume) is a trading terminal for perp DEXs: Hyperliquid, Paradex, Aster, dYdX, Lighter and GMX. It runs from your own account on each venue through a key that can trade and never withdraw, so your funds never move. (It started on Perpl, which is winding down; Perpl support was removed on 2026-12-17.) You pick a mode and a loss you can live with; the code does the trading and the LLM acts as the risk governor.

It is live on Monad mainnet with real money: the terminal at [app.mondaytrade.xyz](https://app.mondaytrade.xyz), and a long-form explanation of every part at [mondaytrade.xyz/system](https://mondaytrade.xyz/system). It was built for Monad Metropolis (Track 01), Perpl's analytics bounty and the Kimi bounty, and the analytics index Perpl's history through Envio HyperSync.

[![CI](https://github.com/moudybk1/monday/actions/workflows/ci.yml/badge.svg)](https://github.com/moudybk1/monday/actions/workflows/ci.yml) [![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[![The Monday site](docs/landing.jpg)](https://mondaytrade.xyz)

## Three modes

The market maker quotes both sides of the book in the markets you choose and earns the spread. It runs until you stop it. Every 15 minutes the LLM reviews how wide and how big it should quote, inside bounds the code enforces; it never places an order itself. You give it a margin and a daily stop loss; when the loss is hit it cancels its orders and closes what it holds.

Agentic Trade is a scalping session on one market. You say long or short, Monday reads the daily and 4-hour charts, and then scalps your side on the 15 minute chart while both point your way, one position at a time, until the session's stop loss or take profit (both a share of its margin) or its time is up. Each scalp's stop and target rest on the venue as real orders from the moment it fills.

TWAP builds a position in slices, as maker orders where it can, so a big order does not move a thin book. It starts at once, or later at a time or a price you set. It takes up to a day to build and then holds the position under a stop loss (and an optional target) that also rest on the venue. You can give it a price it must not pass. A position can be closed the same way, all of it or a share: a TWAP's own, or one you opened by hand, with its stop loss still on.

All three can run at the same time, each in its own markets, and the LLM writes a short read of the market before you start any of them.

Custody is simple. Your collateral stays in your own account on each venue; only your wallet can withdraw. Monday holds a trade-only key per venue (an agent or API wallet, a subkey, a trade-scoped key or a subaccount), stored encrypted, and refuses any key that could withdraw. Stop and Kill are one click, and revoking the key on the venue cuts Monday off at once. Signing in is a signed message from your wallet, no gas.

## How the market maker works

Three loops on three clocks. The fast ones are plain code, so nothing urgent waits on a model.

The engine runs every second. It prices both quotes from the venue's book, blended toward the reference market where these perps are priced first, with a spread from recent volatility and the floor you set, skew from the position and from the shape of the book, and a size capped at a slice of an hour's volume. It opens one position at a time and then only works the exit, in profit or at breakeven after ten minutes. Orders are post-only and never cross the book. All of this is pure functions with unit tests.

The reflex runs on the next tick after something happens: a burst of trading by Smart Traders (wallets with a consistent profit record, from Nansen's labels), a move in the reference market that the venue's book has not caught up with, or a fill on Monday's own quote. It pulls or widens the side that is about to get run over, for a short while.

The governor is an LLM, every 15 minutes per market. It gets a snapshot (flow, volatility, funding, the position, today's result and fill quality, your limits, and what the fixed rules would choose) and answers with spread and size multipliers, a position cap, whether to quote at all, and a reason in plain words. The code validates and clamps every number, hashes the decision together with its evidence, and publishes it at `/decisions/<id>`. If the LLM is slow or down, or the day's reviews are used up (`GOVERNOR_DAILY_CAP`), the rules take over.

Every order also passes a risk gate: a 1% band around the oracle, position and account caps, a leverage check, your daily stop loss (a warning at 70%, kill and flatten at 100%), a margin floor so the kill fires before the venue's maintenance margin, a kill when market data stops for 30 seconds, and a kill after three failed orders in a row.

## Running it

You need Node 22.13 or newer.

```bash
npm install
npm run dev
```

Open http://localhost:3000. Without a `.env` everything is simulated, including the market, so there is nothing to set up first. The landing page shows the house account quoting; "Launch app" and then "Use a demo account" takes you through the real onboarding (any token and secret pass the key step), and the terminal has buttons that fire a Smart Trader burst so you can watch the reflex react.

Paper mode uses each venue's real book, tape, candles and the real Smart Trader feed, but simulates the orders. They fill the way a real order at that price would, queue position included.

```bash
VENUE=paper NETWORK=mainnet npm run dev
```

To go live, copy `.env.example` to `.env`. Each block there switches one piece from simulated to real, and they are independent of each other:

| Piece | Switched on by |
| --- | --- |
| Smart Trader data | `NANSEN_API_KEY` (the first boot backfills 7 days) |
| Real orders | `VENUE=live` (or `TESTNET_MODE=yes` beside paper) and `MONDAY_MASTER_KEY`; testnet unless `NETWORK=mainnet`. `VENUES` lists the venues besides Hyperliquid |
| LLM (governor) | `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_THINKING_OFF`; a separate governor model with `GOVERNOR_LLM_*` |
| Policies and decisions on Monad | `MONDAY_REGISTRY_ADDRESS` and `AGENT_LOGGER_PRIVATE_KEY` |
| Telegram alerts | `TELEGRAM_BOT_TOKEN`: each user then links their own chat from the bell in the app. `TELEGRAM_CHAT_ID` is the operator's own chat, told about every account |

Simulated signals never drive real orders: with a live venue and no Nansen key there is simply no Smart Trader signal, and the regime comes from volatility alone.

Before anyone can trade on a venue through Monday they need an account there with collateral, and a trade-only key added on Account → Venues. Each venue's key and how to make it is in [docs/venue-testing.md](docs/venue-testing.md).

### Real money

`NETWORK=mainnet` with `VENUE=live` places real orders with real collateral. The server will not start that way until `ALLOW_REAL_FUNDS=yes` is set. It checks the RPC's chain id at boot, and it only accepts a policy whose margin covers the full inventory at its leverage plus the whole daily loss, so the loss kill always comes before the venue's maintenance margin. `CAP_QUOTE_USD`, `CAP_INVENTORY_USD` and `CAP_DAILY_LOSS_USD` can cap every user's policy, and Agentic Trade and TWAP need `PLANS_LIVE=yes`. On real funds the plans are off until the operator turns them on: `PLANS_LIVE=yes` for Agentic Trade and TWAP, and `NEUTRAL_LIVE=yes`, separately, for Delta Neutral, which trades a second venue as its hedge leg.

Monday has been trading real money on mainnet since 2026-10-08. Test changes in paper mode first. Venues block some countries (dYdX and Paradex: the US and Canada), so host the server somewhere they serve users.

## Deploying

One machine runs the trading server, the web app and Caddy for TLS.

```bash
git clone https://github.com/moudybk1/monday.git && cd monday
cp .env.example .env   # DOMAIN, WEB_ORIGIN (https://app.<DOMAIN>), API_PUBLIC_URL, SITE_URL, APP_URL, ANALYTICS_URL, SESSION_SECRET, MONDAY_MASTER_KEY
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
```

Point A records for `DOMAIN` and `app.DOMAIN` at the machine and Caddy gets the certificates. If the host already runs Caddy, add `infra/docker-compose.host-caddy.yml` and use `infra/host-caddy.caddy`. The databases live in `apps/server/data` on the host; `scripts/backup-db.sh` backs up the account database. Never run two Mondays on the same Perpl account.

### CI and CD

CI (`.github/workflows/ci.yml`) runs on every pull request and every push to `main`: typecheck, tests, and a build of both Docker images, so a broken Dockerfile or Next build shows on the PR.

Deploys are by hand only, since a deploy restarts the bot. **Actions → Deploy → Run workflow** on `main` runs the checks again on that commit, waits for an approval in the `production` environment, then runs `infra/deploy.sh` on the VPS over SSH. That script fast-forwards the checkout to the commit, backs up the account database, builds the new images while the old containers keep trading, swaps them, and waits for server and web to pass their health checks (it prints the logs and fails if they don't). The same script works by hand on the VPS: `infra/deploy.sh`.

One-time setup, in **Settings → Environments → New environment** `production`:

1. Add yourself under **Required reviewers**, and limit **Deployment branches** to `main`.
2. Add the secrets `VPS_HOST`, `VPS_USER`, `VPS_PATH` (the checkout on the VPS), `VPS_PORT` (if not 22), `VPS_SSH_KEY` (the private half of a key made only for deploys, whose public half is in that user's `~/.ssh/authorized_keys`), and `VPS_KNOWN_HOSTS` (the output of `ssh-keyscan -p PORT HOST`, so the job only talks to that host).
3. The deploy user needs to run `git` in the checkout and `docker compose`, and `sqlite3` and `curl` should be installed for the backup and the health checks.

## Layout

```
apps/web         Next.js: site, terminal, setup, decision records
apps/server      one Node process: REST and WebSocket API, Smart Trader collector, per-user runners, plans, governor
  src/venue      the seam between Monday and the exchange: sim.ts, paper.ts and one live adapter per venue (hyperliquid/, paradex/, aster/, dydx/, lighter/, gmx/)
packages/core    pure strategy math and shared types: quoting model, reflexes, scalper, plans, analytics
contracts        MondayRegistry (Solidity, Foundry): user limits and decision hashes on Monad
infra            Dockerfiles, docker-compose, Caddyfile
```

The browser only ever talks to its own origin (`/api` is proxied), so the session cookie is httpOnly and SameSite=Strict and the live stream uses a one-time ticket. Venue keys are sealed with AES-256-GCM and only decrypted in memory when a session opens. Each order goes through one risk gate and one scheduler (risk work first), and is written down with the market it saw, so any fill can be traced back to the quote, the signal and the decision behind it.

## Tests

```bash
npm test                 # strategy, runner, plans, paper venue, collector, governor, analytics, venue adapters against recorded frames
npm run typecheck
npm run build            # production build of the web app
cd contracts && forge test
cd apps/server && npx tsx src/venue/hyperliquid/smoke.ts    # public data; TESTNET=1 with a testnet key places one far post-only order, amends and cancels it
```

CI runs the typecheck and the tests on every push and pull request.

## What to know before using it

Market making can lose money. The exits in profit and the reference-market guard helped on the fills we have, but fees and adverse fills still make round trips lose, and nothing here promises a profit. Smart Trader signals can be wrong or late; Monday only steps aside on them, it never predicts with them. The registry contract has its Foundry tests but is not deployed in the live setup, so decisions are hashed and published by the app rather than anchored on-chain. Kill is the emergency stop: it closes every position on the account, including ones you opened yourself.

The venue adapters were written from each venue's public API docs. Claude Code was used as a pair programmer throughout, with the author directing and reviewing the work.

## License

MIT
