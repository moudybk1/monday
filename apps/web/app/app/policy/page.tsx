'use client';

import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { VENUES, type DashboardState, type MarketStats, type Policy, type PolicyLimits } from '@monday/core';
import { statusText } from '@/components/agent';
import { PolicyForm, draftFits, draftFrom, draftOk, startBody, startProblem, toBody, type PolicyDraft } from '@/components/policy-form';
import { Button, Notice, Panel, Skeleton, Tag } from '@/components/ui';
import { api } from '@/lib/api';
import { currentVenue, keyPath } from '@/lib/venue';
import { fmtTime, fmtUsd, shortHash } from '@/lib/format';
import { useAgentAuthorized, useAppConfig, useMe, useRegistry, type PolicyView } from '@/lib/wallet';

export default function PolicyPage() {
  const me = useMe().data!;
  const cfg = useAppConfig().data;
  // The venue this policy's account trades on, and its app (the testnet one on testnet).
  const venueSpec = VENUES[me.venue];
  const v = { name: venueSpec.name, appUrl: cfg?.mode === 'testnet' ? venueSpec.testnetAppUrl ?? venueSpec.appUrl : venueSpec.appUrl };
  const qc = useQueryClient();
  const router = useRouter();
  const registry = useRegistry();
  const authorized = useAgentAuthorized(me.demo ? null : (cfg?.registry as `0x${string}` | null | undefined), cfg?.agentAddress as `0x${string}` | null | undefined);
  const view = useQuery({ queryKey: ['policy'], queryFn: () => api<PolicyView>('/policy') });
  // Running plans' margins are not the market maker's to plan with.
  const acct = useQuery({ queryKey: ['venue-account'], queryFn: () => api<{ balanceUsd: number | null; makerAvailableUsd?: number | null }>('/account') }).data;
  const balance = acct?.makerAvailableUsd ?? acct?.balanceUsd ?? null;
  // The bot's own state, for Start and Stop here. Polled: the terminal holds the live stream.
  const bot = useQuery({ queryKey: ['agent-state'], queryFn: () => api<DashboardState>('/state'), refetchInterval: 5_000 }).data;
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  // The chosen markets' last day of volume, for how soon a volume target could be reached.
  const volumes = useQueries({ queries: (draft?.markets ?? []).map((sym) => ({ queryKey: ['pretrade', sym], queryFn: () => api<MarketStats>(`/plans/pretrade?sym=${sym}`), staleTime: 5 * 60_000 })) });
  const dayVolumeUsd = volumes.length && volumes.every((q) => q.data?.volume24hUsd != null) ? volumes.reduce((a, q) => a + q.data!.volume24hUsd!, 0) : null;
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const disconnect = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (view.data && !draft) setDraft(draftFrom(view.data.pending?.policy ?? view.data.policy));
  }, [view.data, draft]);
  if (view.isError && !view.data) {
    return <div className="py-8"><Notice tone="warn" action={<Button size="sm" variant="ghost" onClick={() => void view.refetch()}>Try Again</Button>}>Could not load your settings: {view.error instanceof Error ? view.error.message : 'the server did not answer.'}</Notice></div>;
  }
  if (!draft || !view.data) return <div className="grid gap-4 py-8"><Skeleton className="h-8 w-56" /><Skeleton className="h-96" /></div>;

  const specs = cfg?.specs ?? {};
  const caps = cfg?.caps ?? null;
  const pending = view.data.pending;
  // Three states a reader must tell apart: edits not saved, saved but waiting for the wallet, and saved and in force.
  const savedPolicy = pending?.policy ?? view.data.policy;
  const unsaved = !sameLimits(savedPolicy, draft);
  const mustSign = Boolean(cfg?.registry) && !me.demo;
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['policy'] }), qc.invalidateQueries({ queryKey: ['me'] })]);
  const failed = async (e: unknown) => {
    const msg = e instanceof Error ? e.message.split('\n')[0] : 'Could not save.';
    await qc.invalidateQueries({ queryKey: ['policy'] });
    setNote({ ok: false, text: /rejected|denied/i.test(msg) ? 'You declined the transaction. The settings in force stay as they were until you sign.' : msg });
  };
  const save = async () => {
    setNote(null);
    setBusy('Saving');
    try {
      const res = await api<PolicyView>('/policy', { method: 'PUT', body: toBody(draft) });
      // The server refits a template to the balance it reads now: show exactly what it saved (the take profit is the page's).
      setDraft({ ...draftFrom(res.pending?.policy ?? res.policy), takeProfitPct: draft.takeProfitPct, runMin: draft.runMin, volumeMult: draft.volumeMult, repeat: draft.repeat, cleanup: draft.cleanup, cleanupMin: draft.cleanupMin });
      if (res.pending?.onchain) await registry.publish(res.pending.onchain, setBusy);
      await refresh();
      setNote({ ok: true, text: res.pending ? 'Published on Monad. Flume uses the new settings from its next tick.' : 'Saved. Flume uses the new settings from its next tick.' });
    } catch (e) {
      await failed(e);
    } finally {
      setBusy(null);
    }
  };
  // A saved policy waiting for the wallet: sign that one again, never save a new one.
  const sign = async () => {
    if (!pending?.onchain) return;
    setNote(null);
    try {
      await registry.publish(pending.onchain, setBusy);
      await refresh();
      setNote({ ok: true, text: 'Published on Monad. Flume uses the new settings from its next tick.' });
    } catch (e) {
      await failed(e);
    } finally {
      setBusy(null);
    }
  };
  const authorize = async () => {
    setNote(null);
    try {
      await registry.authorize(cfg!.registry as `0x${string}`, cfg!.agentAddress as `0x${string}`, setBusy);
      setNote({ ok: true, text: 'Agent authorised. Its decisions are logged on Monad from now on.' });
    } catch (e) {
      const msg = e instanceof Error ? e.message.split('\n')[0] : 'Transaction failed.';
      setNote({ ok: false, text: /rejected|denied/i.test(msg) ? 'You declined the authorisation. Decisions stay off-chain until you authorise.' : msg });
    } finally {
      setBusy(null);
    }
  };
  // Start and Stop act on the settings in force, so they only show once nothing is waiting to be saved or signed.
  // Start also waits for a balance that carries them: the summary says what is missing (the server refuses it too).
  const botAction = async (what: 'start' | 'pause') => {
    setNote(null);
    setBusy(what === 'start' ? 'Starting' : 'Stopping');
    try {
      await api(`/agent/${what}`, { method: 'POST', body: what === 'start' ? startBody(draft) : undefined });
      await qc.invalidateQueries({ queryKey: ['agent-state'] });
      // Started: the terminal is where the quotes, fills and position show, as onboarding's Start does.
      if (what === 'start') return router.push('/app');
      setNote({ ok: true, text: "Stopped. Flume's orders are cancelled; any position stays open for you." });
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error ? e.message.split('\n')[0] : 'Could not reach the bot.' });
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setNote(null);
    try {
      await api(keyPath(currentVenue()), { method: 'DELETE' });
    } catch (e) {
      // e.g. Flume is still cancelling orders: say so instead of looking disconnected.
      return setNote({ ok: false, text: e instanceof Error ? e.message : 'Could not disconnect.' });
    }
    await qc.invalidateQueries({ queryKey: ['me'] });
    router.push('/app');
  };

  const ready = draftOk(draft, balance, caps, specs);
  const running = bot?.status === 'quoting';
  const action = unsaved
    ? <Button size="lg" className="w-full" onClick={save} disabled={busy !== null || !ready}>{busy ?? (mustSign ? 'Save and Sign' : 'Save Settings')}</Button>
    : pending?.onchain && !registry.canSign
      ? <Button size="lg" className="w-full" onClick={registry.reconnect}>Reconnect Wallet</Button>
      : pending?.onchain
        ? <Button size="lg" className="w-full" onClick={sign} disabled={busy !== null}>{busy ?? 'Sign on Monad'}</Button>
        : bot && bot.status === 'quoting'
          ? <Button size="lg" variant="ghost" className="w-full" onClick={() => void botAction('pause')} disabled={busy !== null}>{busy ?? 'Stop Bot'}</Button>
          : bot && <Button size="lg" className="w-full" onClick={() => void botAction('start')} disabled={busy !== null || bot.closing != null || !draftFits(draft, balance) || startProblem(draft) != null}>{busy ?? 'Start Bot'}</Button>;

  return (
    <div className="page-in grid gap-5 py-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="display text-[1.75rem]">Market Maker</h1>
          <p className="mt-1 text-[14px] text-fg-2">The rules Flume trades by. They stay in force until you change them.</p>
        </div>
        {me.hasKey && <Tag>{v.name} account</Tag>}
      </header>

      {pending && (
        <Notice tone="warn">
          Saved but not in force yet: it applies once your wallet publishes it on Monad.{!registry.canSign && ' The wallet connection was lost: reconnect the wallet you signed in with.'}
        </Notice>
      )}
      {!pending && authorized === false && (
        <Notice tone="warn" action={registry.canSign
          ? <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void authorize()}>Authorise Agent</Button>
          : <Button size="sm" variant="ghost" onClick={registry.reconnect}>Reconnect Wallet</Button>}>
          Your settings are published, but Flume&apos;s agent is not authorised to log its decisions in MondayRegistry yet. One signature completes it.
        </Notice>
      )}

      {/* Take profit goes with Start and stays with that run: while it runs, show the run's target, not a draft that would not apply. */}
      <PolicyForm takeProfit={!running} dayVolumeUsd={dayVolumeUsd} value={draft} onChange={(d) => { setDraft(d); setNote(null); }} available={cfg ? (Object.keys(cfg.specs) as PolicyDraft['markets']) : ['BTC']} caps={caps} balance={balance} specs={specs}>
        <div className="flex items-center justify-between text-[13px]">
          <span className="text-fg-3">Settings</span>
          <Tag tone={unsaved || pending ? 'warn' : 'neutral'}>{unsaved ? 'Unsaved changes' : pending ? 'Waiting for signature' : 'In force'}</Tag>
        </div>
        {running && (
          <div className="flex items-center justify-between text-[13px]">
            <span className="text-fg-3">Take Profit, This Run</span>
            <span className="num text-fg">{bot.session?.takeProfitUsd != null ? fmtUsd(bot.session.takeProfitUsd) : 'Uncapped'}</span>
          </div>
        )}
        {running && bot.session && (bot.session.endsAt != null || bot.session.volumeTargetUsd != null) && (
          <div className="flex items-center justify-between text-[13px]">
            <span className="text-fg-3">Run Ends</span>
            <span className="num text-fg">{[bot.session.endsAt != null && `at ${fmtTime(bot.session.endsAt, false)}`, bot.session.volumeTargetUsd != null && `${fmtUsd(bot.session.volumeUsd, 0)} of ${fmtUsd(bot.session.volumeTargetUsd, 0)} traded`].filter(Boolean).join(', ')}{bot.session.repeat ? `, ${bot.session.repeat} more after` : ''}</span>
          </div>
        )}
        {bot && (
          <div className="flex items-center justify-between text-[13px]">
            <span className="text-fg-3">Bot</span>
            <Tag tone={bot.closing ? 'warn' : bot.status === 'quoting' ? 'bid' : bot.status === 'killed' ? 'ask' : 'neutral'}>{statusText(bot)}{bot.status === 'killed' && bot.killReason ? `: ${bot.killReason.replace('_', ' ')}` : ''}</Tag>
          </div>
        )}
        {action}
        {note && <p role={note.ok ? 'status' : 'alert'} className={note.ok ? 'text-[13px] text-fg-2' : 'text-[13px] text-ask-fg'}>{note.text}</p>}
        <p className="text-[13px] text-fg-3">{running ? 'Saving applies to the running bot from its next tick. Its take profit, run length, volume target and repeats were set at Start: to change them, Stop and Start again. Stop cancels its orders and leaves positions; Kill and Flatten is in Agentic.' : 'Saving does not start the bot. Start runs it with the settings in force and the take profit above.'}</p>
        {view.data.onchainTx && (
          <p className="text-[13px] text-fg-3">
            In force on Monad since {cfg ? <a className="font-mono underline underline-offset-2" href={`${cfg.explorerUrl}/tx/${view.data.onchainTx}`} target="_blank" rel="noreferrer">{shortHash(view.data.onchainTx)}</a> : <span className="num">{shortHash(view.data.onchainTx)}</span>}.
          </p>
        )}
      </PolicyForm>

      <Panel title="Account Access">
        <div className="grid gap-5 p-4 text-[13px] sm:grid-cols-3">
          <div>
            <p className="font-medium">Withdraw</p>
            <p className="mt-1 text-fg-2">Always on {v.name}, from your own wallet. Stop Flume first so no order is resting while you move funds.</p>
            {v.appUrl && <a href={v.appUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 underline underline-offset-2">Open {v.name} <ArrowSquareOutIcon size={12} /></a>}
          </div>
          <div>
            <p className="font-medium">Revoke the Key</p>
            <p className="mt-1 text-fg-2">Delete the key on {v.name} and Flume loses access at once. It notices, stops, and tells you.</p>
          </div>
          <div>
            <p className="font-medium">Disconnect</p>
            <p className="mt-1 text-fg-2">Cancels Flume&apos;s orders, stops the agent and deletes the stored key for account <span className="num">{me.accountId}</span>. Open positions stay.</p>
            <Button variant="danger" size="sm" className="mt-2" onClick={() => disconnect.current?.showModal()}>Disconnect</Button>
          </div>
        </div>
      </Panel>

      <dialog ref={disconnect} className="m-auto w-[min(92vw,26rem)] rounded-sm border border-line-2 bg-canvas p-6 text-fg">
        <h2 className="display text-2xl">Disconnect Flume?</h2>
        <p className="mt-3 text-sm text-fg-2">Orders are cancelled and the stored key is deleted. Any open position stays in your {v.name} account for you to manage. To come back you paste a key again.</p>
        <form method="dialog" className="mt-6 flex justify-end gap-2">
          <Button type="submit" variant="ghost">Stay Connected</Button>
          <Button type="submit" variant="danger" onClick={() => void remove()}>Disconnect</Button>
        </form>
      </dialog>
    </div>
  );
}

/** The draft says the same as a saved policy: same markets, limits and quoting. The preset's name alone is no change. */
function sameLimits(p: Policy | null, d: PolicyDraft): boolean {
  if (!p || p.markets.join() !== d.markets.join() || !(Object.keys(d.limits) as (keyof PolicyLimits)[]).every((k) => p[k] === d.limits[k])) return false;
  const refMode = p.refMode ?? 'grid';
  // The rest compared as what Save would send, so a field typed back to what is saved is no change.
  const sent = toBody(d);
  const anchored = refMode === 'anchor' || refMode === 'rgrid';
  const hours = (x: Policy['schedule']) => (x ? `${x.from}-${x.to}-${x.days?.length && x.days.length < 7 ? [...x.days].sort().join() : 'all'}` : '');
  return refMode === d.refMode && (p.participation ?? 'normal') === d.participation && (refMode !== 'blend' || (p.blendWeight ?? 0.5) === d.blendWeight)
    && (p.biasBps ?? 0) === (sent.biasBps ?? 0) && (p.targetUsd ?? 0) === (sent.targetUsd ?? 0)
    && (!anchored || (p.resetBps ?? null) === (sent.resetBps ?? null)) && hours(p.schedule) === hours(sent.schedule);
}
