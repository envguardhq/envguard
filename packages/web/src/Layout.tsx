import type { ReactNode } from 'react';
import type { Key, Lang } from './i18n.js';

export type Page = 'diff' | 'inspector';

function Logo() {
  return (
    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2.5l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6l8-3z" fill="#6366F1" />
      <circle cx="12" cy="10.5" r="2.2" fill="#fff" />
      <path d="M12 12.5v3.5" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

const ICONS: Record<Page, ReactNode> = {
  diff: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="9" r="2.5" /><path d="M6 8.5v7M18 11.5c0 3-3 3.5-6 4.5" />
    </svg>
  ),
  inspector: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" />
    </svg>
  ),
};

export function Layout(props: {
  t: (k: Key) => string;
  lang: Lang;
  setLang: (l: Lang) => void;
  page: Page;
  go: (p: Page) => void;
  project: string | null;
  children: ReactNode;
}) {
  const { t, lang, setLang, page, go } = props;
  const nav: [Page, Key][] = [
    ['diff', 'navReleaseDiff'],
    ['inspector', 'navInspector'],
  ];
  return (
    <div className="flex flex-wrap min-h-screen bg-page">
      <aside className="flex-[1_1_248px] max-w-full bg-navy text-side px-4 py-6 box-border flex flex-col gap-6">
        <div className="flex items-center gap-2.5 px-2">
          <Logo />
          <span className="font-display text-xl font-bold text-white tracking-[-0.01em]">EnvGuard</span>
        </div>
        <div className="flex flex-col items-start gap-0.5 bg-navy-2 border border-navy-line rounded-[10px] px-3 py-2.5 text-white text-sm min-h-11 justify-center">
          <span className="text-[11px] text-side-dim uppercase tracking-[0.06em]">{t('project')}</span>
          <span className="font-mono font-semibold">{props.project ?? '—'}</span>
        </div>
        <nav className="flex flex-col gap-1" aria-label={t('navLabel')}>
          {nav.map(([p, key]) => (
            <a
              key={p}
              href={p === 'diff' ? '/' : '/inspector'}
              aria-current={page === p ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault();
                go(p);
              }}
              className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium no-underline hover:bg-navy-hover hover:text-white ${page === p ? 'bg-navy-active text-white' : 'text-side'}`}
            >
              {ICONS[p]}
              {t(key)}
            </a>
          ))}
        </nav>
        <div className="mt-auto flex flex-col gap-3">
          <div role="group" aria-label={t('langLabel')} className="flex items-center justify-between gap-2 px-2">
            <span className="text-xs text-side-dim">{t('langLabel')}</span>
            <div className="flex gap-0.5 bg-navy-2 border border-navy-line rounded-lg p-[3px]">
              {(['sk', 'en'] as const).map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={lang === l}
                  onClick={() => setLang(l)}
                  className={`border-0 rounded-md min-w-11 min-h-8 text-xs font-bold tracking-[0.04em] cursor-pointer ${lang === l ? 'bg-accent-2 text-white' : 'bg-transparent text-side'}`}
                >
                  {l.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2.5 px-2 py-3 border-t border-navy-active">
            <span className="w-2 h-2 rounded-full bg-[#12B76A] mx-3" aria-hidden="true" />
            <span className="flex flex-col">
              <span className="text-white text-sm font-medium">{t('localMode')}</span>
              <span className="text-xs text-side-dim">{t('localModeHint')}</span>
            </span>
          </div>
        </div>
      </aside>
      <main className="flex-[999_1_560px] min-w-0 px-10 pt-8 pb-14 box-border">
        <div className="max-w-[1080px] mx-auto flex flex-col gap-6">{props.children}</div>
      </main>
    </div>
  );
}
