# What each venue does natively (checked 2026-12-18)

From each venue's official API docs and its public market list. **native** = the venue does it; **emulate** = Flume
must build it from simpler orders; **no** / **n/a** = not possible (GMX has no order book). Anything marked
*unconfirmed* was not settled by the docs.

## Orders and lifecycle

| Venue | Stop-limit | FOK | GTD (expiry) | Trailing | Iceberg | TWAP | Amend price / size | Keeps queue priority | Batch cancel | Dead-man switch | Subaccounts | Spot |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Hyperliquid | native | emulate | emulate | native (perps) | emulate | native (`twapOrder`, ≥$100, 5 min–7 d) | native (`modify`, new oid) | no (*unconfirmed*) | native | native (`scheduleCancel`, ≤10/day) | native (`vaultAddress`; one API wallet signs for all) | native (361 pairs) |
| Paradex | native | emulate | emulate | emulate | emulate | native (algo, market slices) | native (`PUT /orders/{id}`) | *unconfirmed* | native | cancel-on-disconnect (WebSocket) | native (own address and subkey) | 2 pairs |
| Aster | native | emulate | emulate | native (`TRAILING_STOP_MARKET`) | emulate (HIDDEN exists) | emulate | native (LIMIT only, ≤5 per batch) | no (docs: resets) | native (≤10) | native (`countdownCancelAll`, per symbol) | whitelist-gated | 80 pairs (separate host) |
| dYdX v4 | native | emulate (FOK deprecated) | native (`goodTilBlockTime`, ≤95 d) | emulate | emulate | native (flag 128, 5 min–24 h) | replacement (same id) | likely no | short-term only | built in (short-term orders expire) | native (key limitable to one) | none via API |
| Lighter | native | emulate | native (5 min–30 d) | emulate | emulate | native (type 6, 5 min–24 h) | native (`ModifyOrder`) | *unconfirmed* | tx batch; per-market cancel-all | native, but not with the market-whitelisted key Flume requires | native (own index and keys) | 11 pairs |
| GMX v2 | partial | n/a (all or nothing) | emulate | emulate | n/a | native (`createTwapOrder`, 2–30 parts) | native (`updateOrder`, not market orders) | n/a | native (multicall) | no | no (delegated signer only) | swaps |

No venue in this set has a true atomic FOK: Flume's FOK is an IOC that checks the book can fill the whole size first.

Native brackets the adapters can use: Hyperliquid `normalTpsl`, Aster OTO/OCO/OTOCO (`placeStrategyOrder`), Lighter
grouped orders (OTO/OCO/OTOCO), GMX TP/SL with `autoCancel`. RFQ: Paradex (Paradigm, block trades) and Lighter
(open to all, makers whitelisted).

## Markets (public APIs, 2026-12-18)

| Venue | Perps | Spot |
|---|---|---|
| Hyperliquid | 178 active on the main dex (+ ~193 on HIP-3 builder dexes) | 361 pairs |
| Paradex | 76 (+ dated options) | 2 |
| Aster | 584 trading (559 base assets) | 80 |
| dYdX v4 | 47 active | 0 via API |
| Lighter | 216 active | 11 |
| GMX v2 | 145 markets (110 index tokens) | swaps among 23 tokens |

## Gaps that matter for the next builds

1. ~~Dead-man switches are unused~~ Used since 2026-12-18 while the market maker quotes alone (no plan, no Trade tab
   order): Hyperliquid `scheduleCancel`, Aster `countdownCancelAll`, Paradex cancel-on-disconnect, re-armed every 30 s
   for 60 s. Lighter's needs an unrestricted key, which Flume refuses; dYdX and GMX have none.
2. Hyperliquid, Aster and dYdX only send market triggers; each has native stop-limit.
3. Native brackets and TWAP exist on five venues and are not used yet.
4. Amend has no slot in the `Venue` interface (GMX's `amendOrder` sits outside it); losing queue priority on amend is
   documented only for Aster.

## New venues: crosscheck (2026-12-18), not built yet

The test that matters first is Flume's promise: the key it holds can trade and never withdraw or transfer, and Flume
verifies that through the venue's API before it accepts a key.

| Venue | Key provably trade-only via API | Indonesia | Notes |
|---|---|---|---|
| Binance (USDⓈ-M + spot) | yes (`GET /sapi/v1/account/apiRestrictions`: withdrawals, internal and universal transfer off) | unlicensed; on OJK's illegal list (2026-06-22) | Hot wallet hack 2026-10-29; futures stops via `/fapi/v1/algoOrder`; amend loses priority; terms bar using an account "on behalf of any third party" (OMS Toolkit, with KYB, clears it) |
| Bybit (v5) | yes (`GET /v5/user/query-api`: `permissions.Wallet` empty) | global site blocked; bybit.id is spot only | No retail dead-man switch; 10 conditional orders per symbol; keys without IP expire ~90 days |
| OKX (v5) | partly: `perm` shows withdraw, the new Transfer permission (auto-granted to old Trade keys) is unconfirmed | on OJK's illegal list | Good dead-man switch (`cancel-all-after`); unbound keys expire after 14 idle days |
| Bitget (v2 / UTA v3) | yes on Classic (`authorities`: refuse `wwow`, `wtow`, `chow`); UTA transfers ride on `uta_mgt` | not OJK-whitelisted; ISP-blocked from this network | Amend is cancel + new on v2 |
| Gate (v4) | partly: transfer visible, withdraw not in documented permissions (sub-account keys cannot withdraw by design) | **terms bar Indonesia** (also US, Canada) | Best for market making (size-down keeps priority, dead-man switch) |
| Pacifica (Solana) | **no**: an agent key can withdraw (to the owner) and deposit into vaults | unconfirmed | Fails the promise, like edgeX |
| Extended (now on Arc) | **no**: the Stark key can withdraw (to the linked wallet) | not restricted | Fails the promise; 291 of its perps are RFQ-only |

Every CEX needs fixed outbound server IPs that users whitelist on the exchange, and servers outside Indonesia (and
outside the US and China). Building any of them waits on the operator's decision (licensing in Indonesia, the
exchanges' terms for third-party apps, and whether to join their broker programs).
