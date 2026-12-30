# Lighter adapter

Venue `lighter`: Lighter Core, the ZK rollup on Ethereum (mainnet API `https://mainnet.zklighter.elliot.ai`, chain id
304; testnet `https://api.testnet.lighter.xyz`, chain id 300). Docs: https://docs.lighter.xyz

| File | What it does |
| --- | --- |
| `index.ts` | `createLighterDriver`: the VenueDriver, the key form, `credentialsFrom`, `detectAccount` |
| `feed.ts` | Public market data: every perp's stats, order books and the tape for the core and watched markets, candles |
| `trading.ts` | Live trading for one account: key check, quotes, plan orders, fills, positions |
| `tx.ts` | Sends one key's transactions in nonce order, with the tier's rate limit |
| `signer.ts` | The signer interface and the loader for Lighter's official WASM signer |
| `rest.ts`, `socket.ts` | REST helpers, market context, error map; the reconnecting WebSocket |
| `smoke.ts` | Live smoke test (public data; orders only on testnet with a test key) |

Market data and paper trading need nothing below. Live trading needs the signer and a restricted key.

## The signer (operator, once per server)

Lighter signs transactions with its own scheme. Flume does not implement it: it loads Lighter's official Go signer
compiled to WebAssembly. The operator builds it from Lighter's source and points `LIGHTER_SIGNER_WASM` at it.
These are the steps from Lighter's
[TypeScript quickstart](https://docs.lighter.xyz/developers/getting-started/quickstart-typescript) (Go 1.23 or newer):

```shell
git clone https://github.com/elliottech/lighter-go
cd lighter-go
GOOS=js GOARCH=wasm go build -trimpath -o ./build/lighter-signer.wasm ./wasm/

# Go's JS glue file, from your Go install
SRC="$(go env GOROOT)/lib/wasm/wasm_exec.js"
[ -f "$SRC" ] || SRC="$(go env GOROOT)/misc/wasm/wasm_exec.js"
cp "$SRC" ./build/wasm_exec.js
```

Then, in the server's environment:

```shell
LIGHTER_SIGNER_WASM=/absolute/path/to/lighter-go/build/lighter-signer.wasm
```

- `wasm_exec.js` must sit next to `lighter-signer.wasm` and come from the same Go version that built it. Rebuild both
  together.
- Prefer a tagged lighter-go release (`git checkout <tag>` before building; Lighter's docs cite v1.0.12 or newer) and
  rebuild when Lighter announces a signer change.
- The server loads it once, on the first live Lighter connect, and keeps it for the life of the process. Every
  network call stays in Flume's JavaScript: the signer is created with an empty URL and is always given an explicit
  nonce, as the quickstart requires.
- Without it, `connect()` fails with `VenueError('fatal')` saying the signer is not installed. The feed, the specs,
  candles and paper trading are unaffected.

## The key Flume accepts (user)

A Lighter API key can trade, and also withdraw to its owner's address and transfer between the owner's accounts.
Flume only takes a key whose withdrawals and transfers are blocked, which on Lighter means a **market whitelist**:

1. Have a Lighter account (the first deposit creates it; minimum $5 from Ethereum through the app). Note its account
   index (`accountsByL1Address` lists it; a sub-account has its own index and its own keys).
2. Generate an API key and register it at an index from 4 to 254 (0-3 belong to Lighter's apps), in the app or as in
   [Create accounts programmatically](https://docs.lighter.xyz/developers/integration-guides/create-accounts-programmatically).
   Registering replaces whatever key was at that index.
3. Restrict it with [setApiKeyRestrictions](https://docs.lighter.xyz/developers/integration-guides/api-keys#api-key-restrictions)
   (signed by the owner's wallet, `personal_sign`): `market_ids` = the markets Flume should trade, at most 16.
   Optionally an IP whitelist (the Flume server's address) and an expiry (at most 180 days).
   Any active perp works. Mainnet ids of the core markets (2026-12-17; `orderBookDetails` has the rest): ETH 0,
   BTC 1, SOL 2, NEAR 10, HYPE 24, UNI 30, PUMP 45, VVV 69, ZEC 90, MON 91, LIT 120.
4. In Flume, enter the account index, the API key index and the key's private key.

`connect()` checks, before anything is sent: the account exists and belongs to the signed-in wallet; an auth token
signed by the key is accepted (`accountLimits`, which also gives the tier); and the key's `restrictions` (`apikeys`,
read with that token) carry a non-empty `market_ids`. A key without one is refused (`rejected`), so is one whose
whitelist holds no market Lighter lists as an active perp; an expired key is `revoked`. Flume then trades only the
whitelisted markets: an order or quote in any other is refused (`rejected`, naming the whitelist) before it is signed.

A whitelisted key cannot send a cross-market cancel-all or Lighter's dead man's switch (scheduled cancel-all), so this
venue has no `deadman()`. Flume cancels per order, sweeps a kill with one cancel-all per market, and gives its
market-making quotes a one-hour expiry so they do not outlive a crashed server by more than that.

## Tiers

Read from `accountLimits` at connect. Standard: no fees, 40 transactions a minute (and 60 REST requests a minute in
all), 300 ms delay on taker orders, cancels and modifies. Plus: 0.4 / 1 bp, 4,000 a minute. Advanced: 0.4 / 2.8 bp
and up, 4,000+ a minute, 140 ms taker delay. The sender holds to the account tier's limit (orders are refused with
`rate_limited`, cancels wait). The market maker realistically needs Plus or Advanced. The feed's specs quote Plus fees
(read live from `feeTiers`): paper results and cost estimates use them; live fills carry what the account's tier
actually charged.

## Smoke test

```shell
cd apps/server
npx tsx src/venue/lighter/smoke.ts             # mainnet public data
TESTNET=1 npx tsx src/venue/lighter/smoke.ts   # testnet public data
```

It starts the feed, prints how many perps Lighter lists, checks specs, snapshots for BTC and ETH (and prints the
other core markets), the tape, stats without a book for every other market, a watched market's book, candles, and that
a live connect without the signer fails clearly. With `TESTNET=1` **and** these set it also trades on testnet (never
on mainnet):

| Variable | Value |
| --- | --- |
| `LIGHTER_SIGNER_WASM` | the signer built above |
| `LIGHTER_TEST_ACCOUNT_INDEX` | a testnet account index |
| `LIGHTER_TEST_API_KEY_INDEX` | the test key's index (4-254) |
| `LIGHTER_TEST_API_KEY` | the test key's private key |

It connects (the key check above), places a post-only bid 15% under the book in the first whitelisted market of ETH,
BTC, SOL, amends it in place, cancels it, then places and cancels a plan's post-only order by key.

A testnet key: open https://testnet.app.lighter.xyz with a Sepolia wallet, get test USDC from the faucet (Sepolia ETH
for gas from a public faucet), deposit, then register an API key and restrict it to testnet markets as in steps 2-3
above, using testnet's chain id 300 in the restriction message. Testnet market ids differ from mainnet's (ETH 4095,
BTC 4096, SOL 4097 on 2026-12-17) and a testnet reset wipes accounts and keys.

## Behaviour worth knowing

- Markets: `specs()` is every active perp `orderBookDetails` lists (216 on mainnet, 3 on testnet, 2026-12-18), keyed
  by Lighter's symbol, market id = Lighter's market index. Read once at start: a restart picks up new listings.
- Market data: `market_stats/all` brings every market's mark, index, funding and open interest on one subscription.
  Books (`order_book/{id}`) and the tape (`trade/{id}`) run for the core markets always and for any other market from
  `watch(sym)` until `WATCH_TTL_MS` after the last watch, then are unsubscribed; an unwatched market's snapshot has its
  stats and an empty book. At most 40 markets are watched at once (Lighter takes 200 client messages a minute per IP,
  subscriptions included, and a reconnect resends them all): past that the one watched longest ago gives way, unless it
  was watched within the minute.

- Nonces: read from `nextNonce` once, then counted up from what Lighter accepted, one transaction at a time. A
  transaction the API refused leaves its nonce to the next one (as Lighter's docs prescribe); `invalid nonce` (21104)
  rereads it and re-signs once; a send with no answer is looked up by hash before its nonce is used again.
- Leverage is a per-market account setting on Lighter (`UpdateLeverage`), not per order: Flume does not change it.
- A partly filled quote is replaced (cancel + new) rather than modified: the docs leave open whether a modify's size
  counts the filled part. For the same reason `amendOrder` (one ModifyOrder, same order index and key: price, total
  size, trigger price) refuses an order that has partly filled; it also refuses Flume's own quotes (setQuote moves
  those) and any market outside the key's whitelist, before signing.
- RFQ ([guide](https://docs.lighter.xyz/developers/integration-guides/rfq)): Lighter's makers do not send priced
  quotes; they answer an RFQ with a status and post post-only orders on the public book. `requestQuotes` opens one
  (`rfq/create`, the key's auth token), waits `timeoutMs` (10 s by default, 50 s at most), reads the makers' answers
  (`rfq/get`) and, if one said `liquidity_provided`, answers one quote: the live book's average price for the size on
  the taker's side (what the book holds of it, if less), good for a minute. Otherwise none, and the RFQ is closed; an
  untaken quote's RFQ is closed when it lapses. `acceptQuote` sends an IOC limit at the deepest level the quote
  reached, marks the RFQ `order_created` and answers the filled size and average price. Nothing binds the makers until
  then. Both refuse a market outside the key's whitelist before sending anything. Lighter charges Standard accounts
  1 bp on RFQ orders.
- Plan orders: a GTC limit is a GTT limit; GTC, post-only and trigger orders expire a minute short of Lighter's
  longest, 30 days. A trigger with a price is a stop-loss / take-profit limit (GTT), a trigger alone the market
  variant (IOC, its worst price `slippageBps` past the trigger).
- Balance is cross collateral plus isolated positions' allocated margin. `detectAccount(wallet)` returns the wallet's
  master account unless given the account index (it accepts an optional second argument).
- Positions in markets outside the whitelist are left alone (the key cannot trade them), flatten included.
- Lighter allows 50 WebSocket connections per IP: the feed uses one, each live account one.
