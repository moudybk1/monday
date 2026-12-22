'use client';

import { CheckIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { cx } from './ui';

/**
 * A setup path, the same for every mode: its steps on a rail at the left (a row on a phone), the open one beside it.
 * `reachable` is the furthest step that may be opened. The first `locked` steps are behind the reader for good, done
 * before this page. `note` sits under the rail.
 */
export function Steps({ name, steps, current, reachable, locked = 0, onStep, note, children }: { name: string; steps: readonly string[]; current: number; reachable: number; locked?: number; onStep: (i: number) => void; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="page-in grid grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-6 py-8 md:grid-cols-[11rem_minmax(0,1fr)]">
      <nav aria-label={`${name} steps`}>
        <p className="mb-3 hidden text-[13px] font-medium text-fg-3 md:block">{name}</p>
        <ol className="no-bar flex gap-1 overflow-x-auto md:block md:space-y-1">
          {steps.map((label, i) => {
            const active = i === current;
            const done = i < current || i < locked;
            const open = i >= locked && i <= reachable;
            return (
              <li key={label} className="shrink-0">
                <button
                  type="button" disabled={!open} onClick={() => onStep(i)} aria-current={active ? 'step' : undefined}
                  className={cx('flex w-full items-center gap-3 rounded-sm px-2 py-2 text-left text-[14px] transition-colors disabled:cursor-default', active ? 'bg-raised font-semibold' : 'text-fg-2', open && !active && 'hover:bg-raised')}
                >
                  <span className={cx('num grid size-6 shrink-0 place-items-center rounded-sm border text-[13px]', active ? 'border-transparent bg-accent text-accent-fg' : done ? 'border-bid/40 bg-bid/15 text-bid-fg' : 'border-line-2 text-fg-3')}>
                    {done && !active ? <CheckIcon size={12} weight="bold" /> : i + 1}
                  </span>
                  <span className={cx('whitespace-nowrap', !active && 'hidden md:inline')}>{label}</span>
                </button>
              </li>
            );
          })}
        </ol>
        {note && <p className="mt-6 hidden text-[13px] text-fg-3 md:block">{note}</p>}
      </nav>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
