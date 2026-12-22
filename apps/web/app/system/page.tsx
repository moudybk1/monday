import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteFooter, SiteHeader } from '@/components/site-header';
import { Toc } from '@/components/toc';
import { ArrowRightIcon } from '@phosphor-icons/react/dist/ssr';
import { Kicker, Stacked, Tag, cx } from '@/components/ui';
import { at } from '@/lib/hosts';

export const metadata: Metadata = {
  title: 'System',
  description: 'How Flume works: the engine, the reflexes, the LLM as the risk governor, the risk controls, Agentic Trade and TWAP.',
};

// One centred column pair: the contents on the left, the article beside it, nothing left empty on the right.
const WRAP = 'mx-auto max-w-[63rem] px-4 sm:px-8 lg:box-content';
const P = 'mt-4 text-[16px] leading-relaxed text-fg-2';
const H3 = 'mt-10 text-[19px] font-semibold tracking-tight';

const TOC = [
  { id: 'overview', label: 'Overview' },
  { id: 'custody', label: 'Custody and Keys' },
  { id: 'engine', label: 'The Engine' },
  { id: 'reflexes', label: 'Reflexes' },
  { id: 'llm', label: 'LLM, the Risk Governor' },
  { id: 'risk', label: 'Risk Controls' },
  { id: 'plans', label: 'Agentic Trade and TWAP' },
  { id: 'infrastructure', label: 'Infrastructure' },
  { id: 'limits', label: 'Limits' },
];

// Measured on the live decision log (Monad mainnet, 10 Oct 18:59 to 12 Oct 06:17 UTC). Fixed here on purpose:
// the page is a written account of what happened, and it must load the same whatever the servers are doing.
const LLM = { decisions: 167, differed: 120, wider: 114, smaller: 106, capLower: 70, looser: 0, clamped: 0, avgSec: 51 };

// Four LLM decisions as they were recorded, each with its public record (hashes of the parameters and the evidence). The
// last agreed with the rules: the LLM departs from them when the data says to, not by habit. They date from October, when
// Flume still read Smart Trader flow, so they name it; the page says so above them.
const EXAMPLES = [
  { id: 1967, when: '11 Oct 18:04 UTC', set: 'spread 2x, size 0.3x, position cap $75', reason: 'Smart Traders sold about $575k net over the past hour, though the last 15 minutes were quiet. With 79% of the daily loss limit used, Flume is keeping quotes wider and cutting size and inventory to protect the account.' },
  { id: 1903, when: '11 Oct 17:44 UTC', set: 'spread 3x, size 0.3x, position cap $200', reason: 'Smart Traders sold about $576k net over the past 15 minutes, mostly closing longs, and Flume has been losing a little on fills. Quotes stay wide and small with a lower inventory cap until the selling cools.' },
  { id: 1815, when: '11 Oct 17:09 UTC', set: 'spread 2x, size 0.6x', reason: 'Smart Traders were quiet recently, with only about $26k of net buying over the past hour. Volatility is running above normal and 43% of the daily loss limit is used, so Flume is quoting wider and smaller.' },
  { id: 1500, when: '11 Oct 08:26 UTC', set: 'spread 1x, size 1x, position cap $225, the same as the rules', reason: 'Smart Traders placed no trades in the past hour, so there is no one sided flow to defend against. Flume keeps its usual $22 quotes at the normal spread with inventory capped at $225.' },
];

const LOOPS = [
  { name: 'Engine', when: 'every second', who: 'code', text: 'Prices both quotes from the book, the reference market and the position, and changes only what moved enough to matter.' },
  { name: 'Reflexes', when: 'within seconds', who: 'code', text: 'Widen or pull the side that is about to be run over: a move in the reference market, a fill, a lopsided book.' },
  { name: 'Governor', when: 'every 15 minutes', who: 'LLM', text: 'Reads the whole situation and sets how carefully Flume quotes, with a reason in plain words. Never places an order.' },
];

export default function SystemPage() {
  return (
    <>
      <SiteHeader />
      {/* How far through the page the reader is, filled by the scroll position itself. */}
      <div aria-hidden className="progress fixed inset-x-0 top-[72px] z-30 h-0.5 bg-accent" />
      <main className="page-in overflow-x-clip">
        <header className={`${WRAP} relative isolate pt-14 md:pt-20`}>
          <span aria-hidden className="orb float absolute -right-56 -top-10 hidden size-[30rem] blur-[2px] md:block" />
          <div className="relative lg:ml-[17rem]">
          <Kicker>System</Kicker>
          <Stacked as="h1" a="How Flume Works" b="Part by Part" className="mt-6 text-[2rem] sm:text-5xl lg:text-[4rem]" />
          <p className="mt-6 max-w-[62ch] text-[17px] leading-relaxed text-fg-2 md:text-[18px]">
            Flume is an AI trading terminal for perp DEXs (Hyperliquid, Paradex, Aster, dYdX, Lighter and GMX): a market maker, Agentic Trade, TWAP and Delta Neutral, all trading from the user&apos;s own account on each venue. Code quotes and protects; an LLM decides how carefully the market maker quotes and says why, and sums up the market before a trade.
          </p>
          </div>
        </header>

        <div className={`${WRAP} mt-14 grid gap-12 pb-24 lg:mt-20 lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-16`}>
          <nav aria-label="On this page" className="hidden lg:block">
            <div className="sticky top-20">
              <p className="label mb-3">On This Page</p>
              <Toc items={TOC} />
            </div>
          </nav>

          <article className="min-w-0 max-w-[48rem]">
            <Section id="overview" title="Overview">
              <p className={P}>
                Three loops run at three speeds. The fast ones are plain code, so nothing urgent ever waits for a model. The slow one is where judgement pays: it weighs many signals at once and turns them into a few bounded settings.
              </p>
              <ol className="mt-8 grid gap-3 md:grid-cols-3">
                {LOOPS.map((l) => (
                  <li key={l.name} className={cx('rounded-2xl bg-raised p-5', l.who === 'LLM' ? 'shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_45%,transparent)]' : 'shadow-[inset_0_0_0_1px_var(--line)]')}>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[17px] font-semibold tracking-tight">{l.name}</p>
                      <Tag tone={l.who === 'LLM' ? 'accent' : 'neutral'}>{l.who}</Tag>
                    </div>
                    <p className="num mt-1 text-[13px] text-fg-3">{l.when}</p>
                    <p className="mt-3 text-[15px] text-fg-2">{l.text}</p>
                  </li>
                ))}
              </ol>
              <p className={P}>
                What goes in: the venue&apos;s order book, trades, mark and funding over its market-data socket; the account&apos;s orders, fills and positions over its trading socket; the reference market&apos;s mid prices and trade tape, because the smaller venues follow it; and the limits the user set. What comes out: maker orders on the user&apos;s account on the venue, and a public record of every decision.
              </p>
            </Section>

            <Section id="custody" title="Custody and Keys">
              <p className={P}>
                Funds never leave the user&apos;s own account on each venue. Flume trades through a key that can place and cancel orders and can never withdraw or transfer: an agent or API wallet, a subkey, a trade-scoped API key or a subaccount, whichever the venue offers. Flume checks each key with the venue and refuses one that could withdraw. The key is stored encrypted on the server. Users sign in with their wallet (a signed message, no gas, no funds moved).
              </p>
              <p className={P}>
                <b className="text-fg">Stop</b> cancels the market maker&apos;s orders and leaves positions, the user&apos;s own orders and any running Agentic Trade or TWAP alone. <b className="text-fg">Kill</b> cancels every order on the account and closes every position with reduce-only market orders, retrying until the venue confirms; it ends the plans too. Revoking the key on the venue cuts Flume off at once.
              </p>
            </Section>

            <Section id="engine" title="The Engine">
              <p className={P}>Every second, for each market the user picked:</p>
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Fair Price">The venue&apos;s mid, blended toward the reference market&apos;s by the user&apos;s reference mode (none, halfway, or a chosen weight), and ignored past a 50 bps gap.</Item>
                <Item k="Spread">The larger of the user&apos;s minimum and 1.5 times the one-minute volatility, times the governor&apos;s spread multiple, plus the maker fee.</Item>
                <Item k="Skew">Leans with the position (to shed it), the order book and the five-minute trend.</Item>
                <Item k="Placement">In calm and active markets it joins the best price, never closer to fair than the maker fee. A quote at the front keeps its place until it is clearly behind.</Item>
                <Item k="Size">The user&apos;s quote size times the governor&apos;s size multiple, capped at 1, 5 or 10% of an average hour&apos;s volume. Post-only: it never crosses the book.</Item>
              </ul>
              <h3 className={H3}>Exits</h3>
              <p className={P}>
                One entry per position. Once a position is open, Flume only quotes its exit, never adds to it. The exit rests at the entry plus both maker fees and 1 bp; after 10 minutes it drops to the entry plus fees, out at breakeven rather than waiting. New entries stay at least 3 bps on the safe side of the reference price, since a quote the venue is about to move through is the one that loses. Exits are never held back by that rule.
              </p>
            </Section>

            <Section id="reflexes" title="Reflexes">
              <p className={P}>Plain code, no model in the loop:</p>
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Reference First">A 1.5 bps move in three seconds widens the side it runs into, 3 bps pulls it, for six seconds: before the venue&apos;s book catches up.</Item>
                <Item k="After a Fill">A fill widens that side for 30 seconds; two in a minute pull it. The taker who hit it is often still working.</Item>
                <Item k="Lopsided Book">Nine tenths of the depth on one side widens the threatened side for a minute.</Item>
              </ul>
            </Section>

            <Section id="llm" title="LLM, the Risk Governor">
              <p className={P}>
                A market maker&apos;s hardest call is not the price, it is <i>how carefully</i> to quote right now. Fixed rules weigh one signal at a time. The LLM reads the whole situation every 15 minutes per market (sooner when something changes) and answers with a few bounded settings and a reason a non-trader can read.
              </p>

              <h3 className={H3}>What the LLM sees</h3>
              <p className={P}>
                A JSON snapshot of one market: price, one-minute volatility against its normal, funding; Flume&apos;s own position, PnL today, fees, fill quality and fills over the last hour, how long the position is open and what stage it is in; data freshness and order latency; the user&apos;s limits; and what the fixed rules would set.
              </p>

              <h3 className={H3}>What the LLM decides</h3>
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Spread">1 to 4 times normal.</Item>
                <Item k="Size">0 to 1.5 times normal.</Item>
                <Item k="Position Cap">Any amount up to the user&apos;s own limit, never above it.</Item>
                <Item k="Quote or Not">Whether quoting at all looks safe, and for how long the settings hold.</Item>
                <Item k="Reason">One or two plain sentences with the figures behind the call, shown to the user.</Item>
              </ul>

              <h3 className={H3}>Guardrails</h3>
              <p className={P}>
                The LLM never places an order. Its answer is validated against a schema, every number is clamped to the bounds and the user&apos;s policy, and loosening is limited to one step per decision so a single odd answer cannot swing the book. An answer for the wrong market, a late one or a failed call is dropped and the rules answer instead, so the account is always covered. Every decision is stored with keccak256 hashes of its parameters and its evidence, and published.
              </p>

              <h3 className={H3}>What it did on mainnet</h3>
              <dl className="frost mt-6 grid gap-1.5 sm:grid-cols-3">
                <Stat k="LLM Decisions" v={String(LLM.decisions)} sub="real funds, 10 to 12 Oct" />
                <Stat k="Different From the Rules" v={`${Math.round((LLM.differed / LLM.decisions) * 100)}%`} sub={`${LLM.differed} of ${LLM.decisions}, every one more careful`} />
                <Stat k="Looser Than the Rules" v={String(LLM.looser)} sub={`and ${LLM.clamped} answers needed clamping`} />
              </dl>
              <p className={P}>
                Where the LLM departed from the rules it quoted wider {LLM.wider} times, smaller {LLM.smaller} times and lowered the position cap {LLM.capLower} times. It never quoted tighter or bigger than the rules would have, and none of its {LLM.decisions} answers fell outside the bounds. It reacted to things the rules do not weigh together: how much of the day&apos;s loss limit was already used, whether recent fills had been costly, selling that had stopped but might not be over.
              </p>
              <p className={P}>
                These answers date from October, when Flume still read Smart Trader flow, so some of them cite it. Since 16 November it no longer does, and the LLM weighs the rest.
              </p>
              <ul className="mt-6 grid gap-3">
                {EXAMPLES.map((e) => (
                  <li key={e.id} className="rounded-2xl bg-raised shadow-[inset_0_0_0_1px_var(--line)] p-5">
                    <p className="text-[15px] text-fg">&ldquo;{e.reason}&rdquo;</p>
                    <p className="num mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fg-3">
                      <span>BTC, {e.when}</span><span>{e.set}</span>
                      <Link href={at(`/decisions/${e.id}`)} className="text-fg-2 underline decoration-line-2 underline-offset-2 hover:text-fg">Record #{e.id}</Link>
                    </p>
                  </li>
                ))}
              </ul>

              <h3 className={H3}>How it is called</h3>
              <p className={P}>
                Through an OpenAI-compatible API with JSON output. The governor runs the LLM with its reasoning on for the scheduled review: about {LLM.avgSec} seconds an answer, which a 15-minute loop absorbs while the rules hold the book. An early review, after a start, a change of limits or a day&apos;s loss past 70% of its limit, runs with reasoning off and answers in seconds, at most every 10 minutes.
              </p>

              <h3 className={H3}>What the LLM brings</h3>
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Judgement">It combines volatility, fill quality, the position and the loss limit into one call, which rules can only do signal by signal.</Item>
                <Item k="Safety">Its departures from the rules all went toward caution, and it stayed inside the bounds every time.</Item>
                <Item k="Explanation">Every setting comes with a reason in plain words, so a user who is not a trader can see why their bot is quoting the way it is, and check it later.</Item>
              </ul>
            </Section>

            <Section id="risk" title="Risk Controls">
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Stop Loss">The user&apos;s daily limit: reached, Flume stops, cancels and closes positions for the day. It reads cash that fills explain, so a venue sending cash and position updates seconds apart cannot fire it falsely.</Item>
                <Item k="Urgent Exits">Once a position&apos;s open loss reaches a quarter of the stop loss, after an hour, or far past its limit, Flume stops waiting for a profit and works the exit at the best price.</Item>
                <Item k="Every Order">A 1% band around the oracle price, and position, account and leverage checks before anything is sent.</Item>
                <Item k="Margin Floor">Equity below what the limits need stops Flume before the venue&apos;s maintenance margin.</Item>
                <Item k="Bad Data">Quotes are pulled when market data is five seconds old; at 30 seconds Flume stops and closes positions. Three failed orders in a row stop it too.</Item>
                <Item k="Restarts">Flume picks its own resting quotes back up and leaves the user&apos;s orders alone; any cancel or close it owes is retried until the venue confirms.</Item>
                <Item k="Plans">An Agentic Trade or TWAP position always has its stop loss resting on the venue itself, so it holds even if Flume&apos;s server is down. The daily stop loss and a Kill cover the plans&apos; positions as well.</Item>
              </ul>
            </Section>

            <Section id="plans" title="Agentic Trade and TWAP">
              <p className={P}>
                Two more ways to trade from the same account, run by code from start to finish. Each takes a margin and a leverage, trades one market of its own (never one the market maker quotes), and can run while the market maker is stopped. Before either starts, the LLM sums up the daily, 4-hour and hourly charts in a few sentences; the entries and exits are the code&apos;s.
              </p>
              <h3 className={H3}>Agentic Trade</h3>
              <p className={P}>
                A scalping session on a long or short bias. Flume reads the daily and 4-hour trend (the close against a sloping 20-bar average) and re-reads it every 15 minutes. When both agree with the bias it buys dips in an uptrend and sells bounces in a downtrend: the last closed bar two usual bar ranges under its 20-bar average for a long, two over it for a short. When they disagree, or both run against the bias, it waits.
              </p>
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Entry">At market when the trigger bar closes, on the 15 minute chart (on 1 and 5 minutes the fees outweighed the move in every market), at most 0.5% from the mark.</Item>
                <Item k="Exits">From the fill, a stop three bars&apos; usual ranges away (never past 80% of the way to liquidation) rests on the venue as a trigger, and a target three ranges away rests as a maker order. A scalp still open after 48 bars is closed.</Item>
                <Item k="Sizing">Margin times leverage, cut so that one stop can lose at most what is left of the session&apos;s loss limit. A target that does not clear three times the round trip&apos;s fees is skipped.</Item>
                <Item k="Session">Ends at a loss or a profit the user set as a share of the margin, or when its time (up to a week) is up. Stop takes no new scalp and lets the open one reach its exit; Close closes it at once.</Item>
              </ul>
              <h3 className={H3}>TWAP</h3>
              <p className={P}>
                One position built in slices over 5 minutes to 24 hours, so a large order does not move a thin book. Passive sends maker orders only; balanced starts each slice as a maker and takes what is left at the slice&apos;s end; aggressive takes every slice. Slice times and sizes are jittered a little so the pattern is not exact, and a maker slice follows the best price up to three times before it is left where it is.
              </p>
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Start">At once, or up to 7 days ahead at a time or a price the user sets. Until then it sends no order and only its margin is set aside. It does not start if the account has a position or an open order in that market by then, or no longer has the margin.</Item>
                <Item k="Limit Price">A price the slices must not pass: a slice beyond it is skipped, never forced.</Item>
                <Item k="Protection">The stop loss, and the take profit if one is set, are priced from the mark when the TWAP started and rest on the venue as triggers from the first fill, sized to the whole position so later fills are covered.</Item>
                <Item k="After the Build">The position is held until its stop, its target or the user closes it. Stop ends the building and keeps the protection; Close closes the position at market.</Item>
                <Item k="Exit">Closes the position in slices instead, all of it or a share, by the same three styles and with its stop still resting. A position opened by hand on the Trade page can be closed the same way.</Item>
              </ul>
            </Section>

            <Section id="infrastructure" title="Infrastructure">
              <p className={P}>
                One server runs three parts: the trading server (an agent per user, sockets to each venue and the reference market, the API), the web app, and Caddy for TLS. Two sites: mondaytrade.xyz, and app.mondaytrade.xyz for the agent. The terminal streams its state over a compressed WebSocket. Code is TypeScript end to end, with the strategy in pure, unit-tested functions.
              </p>
            </Section>

            <Section id="limits" title="Limits">
              <ul className="mt-3 grid gap-2.5 text-[16px] text-fg-2">
                <Item k="Profit Is Not Promised">Market making at retail size and full maker fees is hard, and earlier versions of Flume lost small amounts. The exit rules in force since 12 October have done better, on a few days of data.</Item>
                <Item k="The LLM Manages Risk">It decides how carefully to quote. It does not create an edge on its own, and the record above covers two days.</Item>
                <Item k="No Smart Trader Signal">Flume read Smart Trader flow until 16 November. It led the next move only weakly, on one market, and replays found it no help to entries, so it is off.</Item>
                <Item k="Scalps and TWAPs">Their triggers are plain chart rules that have not shown an edge of their own in replay; they work the user&apos;s view carefully, they do not supply one.</Item>
                <Item k="Without the LLM">If the LLM is unavailable the rules set every parameter, and the record says so.</Item>
              </ul>
              <div className="mt-10 flex flex-wrap gap-3">
                <Link href={at('/app')} className="group inline-flex h-12 items-center gap-2 rounded-lg bg-fg px-6 text-[15px] font-medium text-canvas transition-opacity hover:opacity-90 active:translate-y-px">
                  Launch App<ArrowRightIcon size={15} weight="bold" className="nudge" />
                </Link>
              </div>
            </Section>
          </article>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20 border-t border-line pt-10 pb-12 first:border-t-0 first:pt-0">
      <p className="num text-[13px] font-medium tracking-[0.08em] text-accent">{String(TOC.findIndex((t) => t.id === id) + 1).padStart(2, '0')} <span className="text-fg-3">/ {String(TOC.length).padStart(2, '0')}</span></p>
      <h2 className="display mt-3 text-[1.9rem] md:text-[2.4rem]">{title}</h2>
      {children}
    </section>
  );
}

function Item({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <li className="grid gap-1 border-l-2 border-line-2 pl-3.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-4">
      <span className="font-semibold text-fg">{k}</span>
      <span>{children}</span>
    </li>
  );
}

function Stat({ k, v, sub }: { k: string; v: string; sub: string }) {
  return (
    <div className="rounded-[15px] bg-raised px-4 py-3.5">
      <dt className="text-[13px] text-fg-3">{k}</dt>
      <dd className="num mt-1.5 text-[28px] font-medium leading-none tracking-tight">{v}</dd>
      <dd className="num mt-2 text-[13px] text-fg-3">{sub}</dd>
    </div>
  );
}
