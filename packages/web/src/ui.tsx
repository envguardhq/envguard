/** Small shared building blocks with the exact look from docs/design/static. */
import type { ReactNode } from 'react';

export const card = 'bg-white border border-line rounded-[16px]';

export function Badge({ children, tone = 'neutral', className = '' }: { children: ReactNode; tone?: Tone; className?: string }) {
  return <span className={`inline-flex items-center gap-1.5 px-[9px] py-[3px] rounded-full text-xs font-semibold whitespace-nowrap ${TONES[tone]} ${className}`}>{children}</span>;
}

export type Tone = 'added' | 'changed' | 'renamed' | 'removed' | 'secret' | 'neutral' | 'auto';
export const TONES: Record<Tone, string> = {
  added: 'bg-added-bg text-added',
  auto: 'bg-added-bg text-added',
  changed: 'bg-changed-bg text-changed',
  renamed: 'bg-renamed-bg text-renamed',
  removed: 'bg-removed-bg text-removed',
  secret: 'bg-secret-bg text-secret',
  neutral: 'bg-neutral-bg text-neutral',
};

export function PageHeader({ crumb, title, children }: { crumb: string; title: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-5">
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] text-ink-2">{crumb}</span>
        <h1 className="m-0 font-display text-[32px] leading-[1.15] tracking-[-0.02em] font-bold">{title}</h1>
      </div>
      {children}
    </header>
  );
}

export function Message({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return (
    <div className={`${card} p-8 flex flex-col gap-3 items-start`} role="alert">
      <h2 className="m-0 text-[17px] font-semibold">{title}</h2>
      <p className="m-0 text-ink-2">{text}</p>
      {action}
    </div>
  );
}
