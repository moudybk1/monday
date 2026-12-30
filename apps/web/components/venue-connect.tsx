'use client';

// Connecting Flume to an account on a venue. The server names each venue's key form (its adapter's
// key fields); on paper there is no key at all, and one click opens a paper account on that venue's real prices.

import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { VenueView } from '@monday/core';
import { Button, Field, INPUT, Notice, PageHead, cx } from '@/components/ui';
import { ApiError, api } from '@/lib/api';
import { keyPath } from '@/lib/venue';
import { VenueRow } from './venue-picker';

/** The key form for one venue, or the paper account's one button. `done` runs once the server has the key. `wide`: the button takes the whole column. `inCard`: under the venue's own name (Account › Venues), so a paper account's button stands alone. `extra` goes with the key: which account it is for, and its name. */
export function VenueConnect({ v, done, wide, inCard, extra }: { v: VenueView; done?: () => void; wide?: boolean; inCard?: boolean; extra?: Record<string, unknown> }) {
  const qc = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ field: string | null; message: string } | null>(null);
  const missing = v.keyFields.filter((f) => !f.optional && !values[f.name]?.trim());

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const body = { ...Object.fromEntries(v.keyFields.filter((f) => values[f.name]?.trim()).map((f) => [f.name, values[f.name].trim()])), ...extra };
      // The venue is named, or the number of the account the tab shows on its own venue would be used on this one.
      await api(keyPath(v.id), { method: 'POST', venue: v.id, body });
      setValues({}); // never keep a secret in the page once it is stored
      await Promise.all([qc.invalidateQueries({ queryKey: ['me'] }), qc.invalidateQueries({ queryKey: ['venues'] })]);
      done?.();
    } catch (e) {
      setErr({ field: e instanceof ApiError ? e.field ?? null : null, message: e instanceof Error ? e.message.split('\n')[0] : 'Could not connect.' });
    } finally {
      setBusy(false);
    }
  };

  if (v.paper && inCard) {
    return (
      <>
        <Button size="sm" onClick={() => void submit()} disabled={busy} title={`${v.name}'s real prices and order book, orders simulated. No key is needed.`}>{busy ? 'Opening' : 'Open a Paper Account'}</Button>
        {err && <p role="alert" className="w-full text-[13px] text-ask-fg">{err.message}</p>}
      </>
    );
  }
  if (v.paper) {
    return (
      <div className="grid gap-4">
        <Notice>Paper trading: {v.name}&apos;s real prices and order book, orders simulated. No key is needed.</Notice>
        {err && <p role="alert" className="text-[14px] text-ask-fg">{err.message}</p>}
        <div><Button size="lg" className={cx(wide && 'w-full')} onClick={() => void submit()} disabled={busy}>{busy ? 'Opening' : `Open a Paper Account on ${v.name}`}</Button></div>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="grid gap-5" noValidate>
      <p className="text-[14px] text-fg-2">{v.key}</p>
      {v.notes.length > 0 && <ul className="grid gap-1 text-[13px] text-fg-3">{v.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {v.keyFields.map((f) => (
        <Field key={f.name} label={f.label + (f.optional ? ' (optional)' : '')} htmlFor={`k-${f.name}`} hint={f.hint} error={err?.field === f.name ? err.message : null}>
          <input
            id={`k-${f.name}`} type={f.secret ? 'password' : 'text'} className={cx(INPUT, 'num')} placeholder={f.placeholder}
            value={values[f.name] ?? ''} onChange={(e) => setValues((s) => ({ ...s, [f.name]: e.target.value }))}
            autoComplete="off" spellCheck={false} required={!f.optional}
          />
        </Field>
      ))}
      {err && !v.keyFields.some((f) => f.name === err.field) && <p role="alert" className="text-[14px] text-ask-fg">{err.message}</p>}
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" size="lg" className={cx(wide && 'w-full')} disabled={busy || missing.length > 0}>{busy ? `Checking the key on ${v.name}` : 'Validate Key'}</Button>
        <a href={v.appUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] text-fg-2 underline underline-offset-2 hover:text-fg">Open {v.name} <ArrowSquareOutIcon size={12} /></a>
      </div>
    </form>
  );
}

/** Where a trading page would be, while the venue the tab shows has no key: the form itself, right there. */
export function VenueConnectPrompt({ v, what = 'trade' }: { v: VenueView; what?: string }) {
  return (
    <div className="page-in mx-auto grid min-h-[calc(100dvh-3.5rem-1px)] max-w-[32rem] content-start gap-5 py-10 md:content-center">
      <PageHead title={`Connect ${v.name} to ${what}`} />
      <div>
        <p className="mb-2 text-[13px] font-medium">Venue</p>
        <VenueRow />
      </div>
      <VenueConnect v={v} wide />
    </div>
  );
}
